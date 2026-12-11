#!/usr/bin/env node
/**
 * backup.ts — dump a PostgreSQL database using a throwaway Docker container
 * for the client tools, optionally reaching the server over an SSH tunnel.
 *
 * Nothing PostgreSQL-related is installed locally: pg_dump/psql come from the
 * `postgres:<version>` image, so switching client versions is just --pg-version.
 *
 * Flow:
 *   1. open an SSH local port-forward to the database (when --ssh-host is given)
 *   2. probe it from inside a container (also reads the server version)
 *   3. run pg_dump in a container, stream the dump to a local file
 *
 * Usage: node backup.ts --ssh-host db.example.com --db-name app --db-user app
 *        node backup.ts --db-host localhost --db-name app --db-user app
 *        node backup.ts --db-container postgres-14.20-db
 *        node backup.ts --help
 */

import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseArgs } from 'node:util'
import { createGzip } from 'node:zlib'

import {
  commonOptions,
  connect,
  containerTargetFrom,
  connectionUri,
  debug,
  fail,
  freePort,
  isVerbose,
  log,
  resolvePassword,
  runScript,
  setVerbose,
  sshConfigFrom,
  timestamp,
  track,
  waitForExit,
} from './pgdocker.ts'

const options = {
  ...commonOptions,

  // --- output ---
  out: { type: 'string', default: './backups' },
  format: { type: 'string', short: 'F', default: 'c' }, // c | p | t | d
  gzip: { type: 'boolean', default: false },
  jobs: { type: 'string', short: 'j' },

  // --- pg_dump passthrough ---
  'schema-only': { type: 'boolean', default: false },
  'data-only': { type: 'boolean', default: false },
  schema: { type: 'string', multiple: true, default: [] as string[] },
  'exclude-table': { type: 'string', multiple: true, default: [] as string[] },
  'no-owner': { type: 'boolean', default: false },
  'no-acl': { type: 'boolean', default: false },
  clean: { type: 'boolean', default: false },
  create: { type: 'boolean', default: false },
  'pg-arg': { type: 'string', multiple: true, default: [] as string[] },
} as const

const HELP = `
backup.ts — PostgreSQL backup via a Docker postgres container, optionally over SSH

SSH (optional — omit entirely to connect straight to --db-host)
  --ssh-host <host>        host to tunnel through
  --ssh-user <user>        SSH user                     (default: current user)
  --ssh-port <n>           SSH port                                (default: 22)
  -i, --ssh-key <path>     identity file — a .pem key pair works as-is
  --pem <path>             alias for --ssh-key
  --ssh-opt <o>            extra "-o" option, repeatable (e.g. --ssh-opt StrictHostKeyChecking=no)

Database (with --ssh-host, addresses are resolved on the remote side)
  --db-container <name>    a running postgres container; the client container
                           joins its network and reads POSTGRES_USER/_DB/
                           _PASSWORD from it as defaults
  --db-host <host>         (default: localhost)
  --db-port <n>            (default: 5432)
  --db-name <name>                                                   (required)
  --db-user <user>                                                   (required)
  --db-password <pw>       else \$PGPASSWORD, else prompted

Container
  --pg-version <v>         postgres image tag           (default: 14)
  --image <ref>            full image ref, overrides --pg-version
  --net-mode <m>           auto | gateway | host | direct   (default: auto)

Output
  --out <dir>              (default: ./backups)
  -F, --format <c|p|t|d>   pg_dump format               (default: c)
                           c/p/t stream straight out of the container;
                           d bind-mounts --out, so on Docker Desktop that
                           directory must be under Settings > Resources >
                           File Sharing
  --gzip                   gzip the dump (plain format only)
  -j, --jobs <n>           parallel jobs (directory format only)

pg_dump passthrough
  --schema-only  --data-only  --no-owner  --no-acl  --clean  --create
  --schema <name>          repeatable
  --exclude-table <pat>    repeatable
  --pg-arg <arg>           raw pg_dump arg, repeatable

Misc
  --local-port <n>         tunnel port (default: a free ephemeral port)
  --dry-run                print what would run, then exit
  -v, --verbose
  -h, --help
`.trim()

function extensionFor(format: string, gzip: boolean) {
  if (format === 'c') return '.dump'
  if (format === 't') return '.tar'
  if (format === 'd') return ''
  return gzip ? '.sql.gz' : '.sql'
}

function pgDumpFlags(a: Record<string, unknown>): string[] {
  const flags: string[] = []
  if (a['schema-only']) flags.push('--schema-only')
  if (a['data-only']) flags.push('--data-only')
  if (a['no-owner']) flags.push('--no-owner')
  if (a['no-acl']) flags.push('--no-acl')
  if (a.clean) flags.push('--clean', '--if-exists')
  if (a.create) flags.push('--create')
  for (const s of a.schema as string[]) flags.push('--schema', s)
  for (const t of a['exclude-table'] as string[]) flags.push('--exclude-table', t)
  flags.push(...(a['pg-arg'] as string[]))
  return flags
}

async function main() {
  let parsed
  try {
    parsed = parseArgs({ options, allowPositionals: false })
  } catch (err) {
    fail((err as Error).message)
  }
  const a = parsed.values as Record<string, any>

  if (a.help) {
    console.log(HELP)
    return
  }
  setVerbose(a.verbose)

  // --- validate ---
  const ssh = await sshConfigFrom(a)
  const container = await containerTargetFrom(a, { defaultDbName: true })
  for (const req of ['db-name', 'db-user']) {
    if (!a[req]) fail(`--${req} is required (see --help)`)
  }

  const format = a.format as string
  if (!['c', 'p', 't', 'd'].includes(format)) {
    fail(`--format must be one of c, p, t, d (got "${format}")`)
  }
  if (a.gzip && format !== 'p') {
    fail('--gzip only applies to the plain format (-F p); c and t are already compressed')
  }
  if (a.jobs && format !== 'd') {
    fail('--jobs only applies to the directory format (-F d)')
  }
  if (a['schema-only'] && a['data-only']) {
    fail('--schema-only and --data-only are mutually exclusive')
  }

  const image = (a.image as string) || `postgres:${a['pg-version']}`
  const dbPassword = await resolvePassword(a)

  const localPort = a['local-port'] ? Number.parseInt(a['local-port'], 10) : undefined
  if (a['local-port'] && (!Number.isInteger(localPort) || localPort! < 1 || localPort! > 65535)) {
    fail(`--local-port must be a valid port number (got "${a['local-port']}")`)
  }

  const outDir = path.resolve(a.out as string)
  const origin = container ? container.name : ssh ? ssh.host : a['db-host']
  const base = `${a['db-name']}_${origin}_${timestamp()}`
  const target = path.join(outDir, base + extensionFor(format, a.gzip))
  const dumpFlags = pgDumpFlags(a)

  if (a['dry-run']) {
    console.log('image:      ', image)
    console.log(
      'route:      ',
      container
        ? `container ${container.name} on network ${container.network} (${container.host}:${container.port})`
        : ssh
          ? `ssh ${ssh.host}:${ssh.port} -> ${a['db-host']}:${a['db-port']}`
          : `direct to ${a['db-host']}:${a['db-port']}`,
    )
    console.log('identity:   ', ssh?.key ?? (ssh ? '(ssh agent / ~/.ssh config)' : '(no ssh)'))
    console.log('connection: ', connectionUri(a['db-user'], '<resolved>', localPort ?? 0, a['db-name']))
    console.log('pg_dump:    ', ['pg_dump', `-F${format}`, ...dumpFlags].join(' '))
    console.log('output:     ', target)
    return
  }

  await mkdir(outDir, { recursive: true })

  // The password reaches the container through the env of `docker run`, so it
  // never appears in an argv that other users could read from `ps`.
  const dockerEnv = { ...process.env, PGPASSWORD: dbPassword }

  const conn = await connect({
    ssh,
    container,
    dbHost: a['db-host'],
    dbPort: a['db-port'],
    dbName: a['db-name'],
    dbUser: a['db-user'],
    image,
    netMode: a['net-mode'],
    localPort: localPort ?? (ssh ? await freePort() : undefined),
    env: dockerEnv,
  })

  try {
    // pg_dump refuses to dump from a newer server than itself, so warn early
    // rather than after a long-running dump aborts.
    const clientMajor = Number.parseInt(String(a['pg-version']), 10)
    if (conn.serverMajor && clientMajor && clientMajor < conn.serverMajor) {
      log(
        `warning: server is PostgreSQL ${conn.serverMajor} but the client image is ${clientMajor}; ` +
          `use --pg-version ${conn.serverMajor} or newer`,
      )
    }
    log(`connected to ${conn.describe} — server is PostgreSQL ${conn.serverMajor || '?'}`)

    const dockerArgs = ['run', '--rm', '-e', 'PGPASSWORD', ...conn.dockerArgs]
    const pgArgs = ['pg_dump', `-F${format}`, ...dumpFlags]
    if (isVerbose()) pgArgs.push('--verbose')

    if (format === 'd') {
      // Directory format writes many files, so it needs a mount rather than a
      // stream. Match the host uid/gid so the result is not owned by root.
      dockerArgs.push('-v', `${outDir}:/backup`, '--user', `${process.getuid?.()}:${process.getgid?.()}`)
      pgArgs.push('-f', `/backup/${base}`)
      if (a.jobs) pgArgs.push('-j', String(a.jobs))
    }
    pgArgs.push(conn.uri(a['db-name']))

    log(`dumping to ${target}`)
    const started = Date.now()
    debug('$ docker', [...dockerArgs, image, ...pgArgs].join(' '))
    const child = track(
      spawn('docker', [...dockerArgs, image, ...pgArgs], {
        env: dockerEnv,
        stdio: ['ignore', format === 'd' ? 'ignore' : 'pipe', 'inherit'],
      }),
    )
    const exitCode = waitForExit(child)

    if (format !== 'd') {
      const sink = createWriteStream(target)
      const stages = a.gzip ? [child.stdout!, createGzip(), sink] : [child.stdout!, sink]
      // @ts-ignore — variadic pipeline stages
      await pipeline(...stages)
    }

    const code = await exitCode
    if (code !== 0) {
      // Do not leave a truncated dump lying around looking like a good backup.
      await rm(target, { recursive: true, force: true })
      fail(`pg_dump exited with code ${code}`)
    }

    const size = (await stat(target)).size
    const secs = ((Date.now() - started) / 1000).toFixed(1)
    log(`done in ${secs}s — ${target} (${(size / 1024 / 1024).toFixed(1)} MiB)`)
  } finally {
    conn.close()
  }
}

runScript(main)
