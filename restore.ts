#!/usr/bin/env node
/**
 * restore.ts — restore a dump into a PostgreSQL database using a throwaway
 * Docker container for the client tools.
 *
 * The counterpart to backup.ts, and it accepts anything backup.ts produces.
 * The target may be reached three ways, and the SSH tunnel is optional:
 *
 *   - remote, through an SSH tunnel   --ssh-host bastion --db-host db.internal
 *   - remote, directly routable       --db-host db.example.com
 *   - local                           --db-host localhost
 *   - a local docker container        --db-container postgres-14.20-db
 *
 * Restoring is destructive, so unless --yes is passed the target is printed
 * and a typed confirmation is required.
 *
 * Usage: node restore.ts backups/app_2026-01-01.dump --db-name app --db-user app
 *        node restore.ts --help
 */

import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseArgs } from 'node:util'
import { createGunzip } from 'node:zlib'

import {
  commonOptions,
  connect,
  containerTargetFrom,
  debug,
  fail,
  freePort,
  isVerbose,
  log,
  promptLine,
  resolvePassword,
  run,
  runScript,
  setVerbose,
  sshConfigFrom,
  track,
  waitForExit,
} from './pgdocker.ts'

const options = {
  ...commonOptions,

  file: { type: 'string', short: 'f' },

  // --- target preparation ---
  'create-db': { type: 'boolean', default: false },
  'drop-db': { type: 'boolean', default: false },
  'maintenance-db': { type: 'string', default: 'postgres' },

  // --- restore behaviour ---
  clean: { type: 'boolean', default: false },
  'no-owner': { type: 'boolean', default: false },
  'no-acl': { type: 'boolean', default: false },
  'single-transaction': { type: 'boolean', default: false },
  'exit-on-error': { type: 'boolean', default: false },
  'continue-on-error': { type: 'boolean', default: false },
  jobs: { type: 'string', short: 'j' },
  schema: { type: 'string', multiple: true, default: [] as string[] },
  table: { type: 'string', multiple: true, default: [] as string[] },
  'pg-arg': { type: 'string', multiple: true, default: [] as string[] },

  // --- misc ---
  list: { type: 'boolean', default: false },
  yes: { type: 'boolean', short: 'y', default: false },
} as const

const HELP = `
restore.ts — restore a PostgreSQL dump via a Docker postgres container

  node restore.ts <dump-file> --db-name app --db-user app [options]

The dump format is detected from its contents: custom (.dump), tar, plain SQL,
gzipped plain SQL, or a directory-format dump.

SSH (optional — omit entirely to connect straight to --db-host)
  --ssh-host <host>        host to tunnel through
  --ssh-user <user>        SSH user                     (default: current user)
  --ssh-port <n>           SSH port                                (default: 22)
  -i, --ssh-key <path>     identity file — a .pem key pair works as-is
  --pem <path>             alias for --ssh-key
  --ssh-opt <o>            extra "-o" option, repeatable

Target (with --ssh-host, addresses are resolved on the remote side)
  --db-container <name>    a running postgres container; the client container
                           joins its network and reads POSTGRES_USER/_DB/
                           _PASSWORD from it as defaults
  --db-host <host>         (default: localhost)
  --db-port <n>            (default: 5432)
  --db-name <name>         database to restore into              (required)
  --db-user <user>                                               (required)
  --db-password <pw>       else \$PGPASSWORD, else prompted

Preparing the target
  --create-db              CREATE DATABASE first if it does not exist
  --drop-db                DROP the database and recreate it  (destroys data)
  --maintenance-db <name>  database to connect to for the above (default: postgres)

Restore behaviour
  --clean                  drop objects before recreating (--clean --if-exists)
  --no-owner  --no-acl     ignore ownership / grants from the dump
  --single-transaction     all-or-nothing; implies stopping on the first error
  --exit-on-error          stop at the first error (archives continue by default)
  --continue-on-error      keep going after errors (plain SQL stops by default)
  -j, --jobs <n>           parallel restore jobs (archive formats only)
  --schema <name>          restore only this schema, repeatable
  --table <name>           restore only this table, repeatable
  --pg-arg <arg>           raw pg_restore/psql arg, repeatable

Container
  --pg-version <v>         postgres image tag           (default: 14)
  --image <ref>            full image ref, overrides --pg-version
  --net-mode <m>           auto | gateway | host | direct   (default: auto)

Misc
  --list                   print the archive's table of contents and exit
  -y, --yes                skip the confirmation prompt
  --local-port <n>         tunnel port (default: a free ephemeral port)
  --dry-run                print what would run, then exit
  -v, --verbose
  -h, --help
`.trim()

// ------------------------------------------------------------ dump format

type Kind = 'custom' | 'tar' | 'plain' | 'directory'

/** Identify a dump from its bytes rather than trusting the file extension. */
function sniff(buf: Buffer): Kind {
  // pg_dump custom archives start with the magic string "PGDMP".
  if (buf.subarray(0, 5).toString('latin1') === 'PGDMP') return 'custom'
  // tar stores "ustar" at offset 257 of the first header block.
  if (buf.length > 262 && buf.subarray(257, 262).toString('latin1') === 'ustar') return 'tar'
  return 'plain'
}

const isGzip = (buf: Buffer) => buf.length > 1 && buf[0] === 0x1f && buf[1] === 0x8b

/** Read enough of the first chunk to sniff, transparently through gzip. */
async function detectKind(file: string): Promise<{ kind: Kind; gzipped: boolean }> {
  const info = await stat(file)

  if (info.isDirectory()) {
    try {
      await stat(path.join(file, 'toc.dat'))
    } catch {
      fail(`${file} is a directory but has no toc.dat — not a directory-format dump`)
    }
    return { kind: 'directory', gzipped: false }
  }
  if (info.size === 0) fail(`${file} is empty`)

  const head = Buffer.alloc(512)
  const fh = await open(file, 'r')
  let bytes: number
  try {
    bytes = (await fh.read(head, 0, head.length, 0)).bytesRead
  } finally {
    await fh.close()
  }
  const raw = head.subarray(0, bytes)

  if (!isGzip(raw)) return { kind: sniff(raw), gzipped: false }

  // Decompress just the first chunk to see what is inside the gzip wrapper.
  const inner = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    const src = createReadStream(file)
    const gunzip = createGunzip()
    const finish = (b: Buffer) => {
      src.destroy()
      gunzip.destroy()
      resolve(b)
    }
    gunzip.on('data', (c: Buffer) => {
      chunks.push(c)
      total += c.length
      if (total >= 512) finish(Buffer.concat(chunks))
    })
    gunzip.on('end', () => resolve(Buffer.concat(chunks)))
    gunzip.on('error', reject)
    src.on('error', reject)
    src.pipe(gunzip)
  })

  return { kind: sniff(inner), gzipped: true }
}

// ---------------------------------------------------------------- helpers

/** A single-quoted SQL literal. */
const sqlLiteral = (s: string) => `'${s.replace(/'/g, "''")}'`
/** A double-quoted SQL identifier. */
const sqlIdent = (s: string) => `"${s.replace(/"/g, '""')}"`

type Psql = (sql: string, db: string) => Promise<{ code: number; stdout: string; stderr: string }>

function makePsql(image: string, dockerArgs: string[], uri: (db: string) => string, env: NodeJS.ProcessEnv): Psql {
  return (sql, db) =>
    run(
      'docker',
      ['run', '--rm', '-e', 'PGPASSWORD', ...dockerArgs, image, 'psql', uri(db), '-tAX', '-c', sql],
      { env },
    )
}

async function prepareTarget(
  psql: Psql,
  cfg: { dbName: string; maintenanceDb: string; dropDb: boolean },
) {
  const { dbName, maintenanceDb } = cfg

  if (cfg.dropDb) {
    log(`dropping database ${dbName}`)
    // Sessions still attached would make DROP DATABASE fail; close them first.
    await psql(
      `select pg_terminate_backend(pid) from pg_stat_activity
       where datname = ${sqlLiteral(dbName)} and pid <> pg_backend_pid()`,
      maintenanceDb,
    )
    const dropped = await psql(`drop database if exists ${sqlIdent(dbName)}`, maintenanceDb)
    if (dropped.code !== 0) fail(`could not drop ${dbName}:\n${dropped.stderr.trim()}`)
  }

  const exists = await psql(`select 1 from pg_database where datname = ${sqlLiteral(dbName)}`, maintenanceDb)
  if (exists.code !== 0) fail(`could not check whether ${dbName} exists:\n${exists.stderr.trim()}`)

  if (exists.stdout.trim() === '1') {
    debug(`database ${dbName} already exists`)
    return
  }

  log(`creating database ${dbName}`)
  const created = await psql(`create database ${sqlIdent(dbName)}`, maintenanceDb)
  if (created.code !== 0) fail(`could not create ${dbName}:\n${created.stderr.trim()}`)
}

// ------------------------------------------------------------------- main

async function main() {
  let parsed
  try {
    parsed = parseArgs({ options, allowPositionals: true })
  } catch (err) {
    fail((err as Error).message)
  }
  const a = parsed.values as Record<string, any>
  const positionals = parsed.positionals as string[]

  if (a.help) {
    console.log(HELP)
    return
  }
  setVerbose(a.verbose)

  // --- input file ---
  if (positionals.length > 1) fail(`expected one dump file, got ${positionals.length}`)
  if (a.file && positionals.length) fail('pass the dump file either as --file or positionally, not both')
  const fileArg = a.file ?? positionals[0]
  if (!fileArg) fail('no dump file given (see --help)')
  const file = path.resolve(fileArg)

  const { kind, gzipped } = await detectKind(file)
  const isArchive = kind === 'custom' || kind === 'tar' || kind === 'directory'
  debug(`detected ${kind}${gzipped ? ' (gzipped)' : ''}`)

  // --- --list needs the archive only, not a database ---
  if (a.list) {
    if (!isArchive) fail('--list only works on archive formats (custom, tar, directory); this is plain SQL')
    await listArchive(file, kind, gzipped, (a.image as string) || `postgres:${a['pg-version']}`)
    return
  }

  // --- validate ---
  const ssh = await sshConfigFrom(a)
  const container = await containerTargetFrom(a)
  for (const req of ['db-name', 'db-user']) {
    if (!a[req]) fail(`--${req} is required (see --help)`)
  }

  if (a['exit-on-error'] && a['continue-on-error']) {
    fail('--exit-on-error and --continue-on-error are mutually exclusive')
  }
  if (a.jobs && !isArchive) fail('--jobs only works on archive formats; plain SQL is replayed serially')
  if (a.jobs && a['single-transaction']) fail('--jobs and --single-transaction cannot be combined')
  if (!isArchive && (a['no-owner'] || a['no-acl'])) {
    fail('--no-owner/--no-acl only apply to archive formats; regenerate the plain dump with those flags instead')
  }
  if (!isArchive && (a.schema?.length || a.table?.length)) {
    fail('--schema/--table only apply to archive formats')
  }

  // Plain SQL is replayed statement by statement, so stopping at the first
  // error is the safe default. Archives routinely emit ignorable errors (a
  // --clean dump dropping objects that are not there yet), so they continue.
  const stopOnError = a['continue-on-error'] ? false : a['exit-on-error'] || a['single-transaction'] || !isArchive

  const image = (a.image as string) || `postgres:${a['pg-version']}`
  const dbPassword = await resolvePassword(a)

  const localPort = a['local-port'] ? Number.parseInt(a['local-port'], 10) : undefined
  if (a['local-port'] && (!Number.isInteger(localPort) || localPort! < 1 || localPort! > 65535)) {
    fail(`--local-port must be a valid port number (got "${a['local-port']}")`)
  }

  // With --create-db/--drop-db the target may not exist yet, so the initial
  // connectivity probe has to go to the maintenance database instead.
  const willPrepare = a['create-db'] || a['drop-db']
  const probeDb = willPrepare ? a['maintenance-db'] : a['db-name']

  const size = (await stat(file)).size
  const route = container
    ? `container ${container.name} on network ${container.network} (${container.host}:${container.port})`
    : ssh
      ? `ssh ${ssh.host}:${ssh.port} -> ${a['db-host']}:${a['db-port']}`
      : `direct to ${a['db-host']}:${a['db-port']}`

  if (a['dry-run']) {
    console.log('file:       ', `${file} (${kind}${gzipped ? ', gzipped' : ''}, ${(size / 1048576).toFixed(1)} MiB)`)
    console.log('image:      ', image)
    console.log('route:      ', route)
    console.log('identity:   ', ssh?.key ?? (ssh ? '(ssh agent / ~/.ssh config)' : '(no ssh)'))
    console.log('target db:  ', `${a['db-name']} as ${a['db-user']}`)
    console.log('prepare:    ', a['drop-db'] ? 'drop + create' : a['create-db'] ? 'create if missing' : 'none')
    console.log('client:     ', (isArchive ? 'pg_restore ' : 'psql ') + restoreFlags(a, isArchive, stopOnError).join(' '))
    return
  }

  // --- confirm, because this overwrites data ---
  if (!a.yes) {
    const actions = [
      a['drop-db'] && `DROP AND RECREATE database "${a['db-name']}"`,
      a.clean && 'drop existing objects before recreating them',
      `restore ${path.basename(file)} into "${a['db-name']}"`,
    ].filter(Boolean)

    console.error('')
    console.error(`  target:  ${a['db-name']} as ${a['db-user']}`)
    console.error(`  route:   ${route}`)
    console.error(`  source:  ${file}`)
    console.error(`           ${kind}${gzipped ? ', gzipped' : ''}, ${(size / 1048576).toFixed(1)} MiB`)
    console.error('')
    for (const action of actions) console.error(`  ! will ${action}`)
    console.error('')
    const answer = await promptLine('  Type "yes" to proceed: ')
    if (answer !== 'yes') fail('aborted')
    console.error('')
  }

  const dockerEnv = { ...process.env, PGPASSWORD: dbPassword }

  const conn = await connect({
    ssh,
    container,
    dbHost: a['db-host'],
    dbPort: a['db-port'],
    dbName: probeDb,
    dbUser: a['db-user'],
    image,
    netMode: a['net-mode'],
    localPort: localPort ?? (ssh ? await freePort() : undefined),
    env: dockerEnv,
  })

  try {
    // A client older than the server cannot reliably replay a dump into it.
    const clientMajor = Number.parseInt(String(a['pg-version']), 10)
    if (conn.serverMajor && clientMajor && clientMajor < conn.serverMajor) {
      log(
        `warning: server is PostgreSQL ${conn.serverMajor} but the client image is ${clientMajor}; ` +
          `use --pg-version ${conn.serverMajor} or newer`,
      )
    }
    log(`connected to ${conn.describe} — server is PostgreSQL ${conn.serverMajor || '?'}`)

    if (willPrepare) {
      await prepareTarget(makePsql(image, conn.dockerArgs, conn.uri, dockerEnv), {
        dbName: a['db-name'],
        maintenanceDb: a['maintenance-db'],
        dropDb: a['drop-db'],
      })
    }

    const uri = conn.uri(a['db-name'])
    const flags = restoreFlags(a, isArchive, stopOnError)
    const dockerArgs = ['run', '--rm', '-e', 'PGPASSWORD', '-e', 'DBURI', ...conn.dockerArgs]
    const env = { ...dockerEnv, DBURI: uri }

    let argv: string[]
    let streamStdin = true

    if (kind === 'directory') {
      // Directory dumps are many files, so they must be mounted, not streamed.
      dockerArgs.push('-v', `${path.dirname(file)}:/restore:ro`)
      argv = ['pg_restore', ...flags, '--dbname', uri, `/restore/${path.basename(file)}`]
      streamStdin = false
    } else if (isArchive && a.jobs) {
      // A parallel restore needs to seek within the archive, which a pipe
      // cannot do — so spool it into the container first, then restore.
      argv = [
        'sh', '-c',
        `cat > /tmp/restore.pgdump && exec pg_restore ${flags.map(shq).join(' ')} --dbname "$DBURI" /tmp/restore.pgdump`,
      ]
    } else if (isArchive) {
      argv = ['pg_restore', ...flags, '--dbname', uri]
    } else {
      argv = ['psql', ...flags, '--dbname', uri]
    }

    // Without -i the container gets no stdin at all and the dump goes nowhere.
    if (streamStdin) dockerArgs.push('-i')

    log(`restoring ${path.basename(file)} into ${a['db-name']}`)
    const started = Date.now()
    debug('$ docker', [...dockerArgs, image, ...argv].join(' '))

    const child = track(
      spawn('docker', [...dockerArgs, image, ...argv], {
        env,
        stdio: [streamStdin ? 'pipe' : 'ignore', 'inherit', 'inherit'],
      }),
    )
    const exitCode = waitForExit(child)

    if (streamStdin) {
      const stages: any[] = [createReadStream(file)]
      if (gzipped) stages.push(createGunzip())
      stages.push(child.stdin!)
      try {
        // @ts-ignore — variadic pipeline stages
        await pipeline(...stages)
      } catch (err: any) {
        // If the client aborted, its exit code is the real story; a broken
        // pipe here is just the symptom.
        if (err?.code !== 'EPIPE' && err?.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw err
      }
    }

    const code = await exitCode
    const secs = ((Date.now() - started) / 1000).toFixed(1)
    if (code !== 0) {
      // pg_restore also exits 1 when it finished but ignored errors along the
      // way, which reads as a mystery unless we say so — the usual cause is
      // restoring over objects that already exist.
      const hint =
        isArchive && code === 1 && !stopOnError
          ? '\nsome items failed (see the errors above); the restore ran to completion but is not clean.' +
            '\nrestoring over an existing database? add --clean, or --drop-db to start from scratch.'
          : ''
      fail(`${isArchive ? 'pg_restore' : 'psql'} exited with code ${code} after ${secs}s${hint}`)
    }

    log(`done in ${secs}s — restored into ${a['db-name']}`)
  } finally {
    conn.close()
  }
}

/** Quote an argument for the `sh -c` spool path. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

function restoreFlags(a: Record<string, any>, isArchive: boolean, stopOnError: boolean): string[] {
  const flags: string[] = []

  if (isArchive) {
    if (a.clean) flags.push('--clean', '--if-exists')
    if (a['no-owner']) flags.push('--no-owner')
    if (a['no-acl']) flags.push('--no-acl')
    if (a['single-transaction']) flags.push('--single-transaction')
    if (stopOnError && !a['single-transaction']) flags.push('--exit-on-error')
    if (a.jobs) flags.push('-j', String(a.jobs))
    for (const s of a.schema as string[]) flags.push('--schema', s)
    for (const t of a.table as string[]) flags.push('--table', t)
    if (isVerbose()) flags.push('--verbose')
  } else {
    flags.push('-v', `ON_ERROR_STOP=${stopOnError ? 1 : 0}`)
    if (a['single-transaction']) flags.push('--single-transaction')
    flags.push('-X') // ignore any ~/.psqlrc that might be baked into the image
  }

  flags.push(...(a['pg-arg'] as string[]))
  return flags
}

/** pg_restore -l, so you can see what is in an archive before restoring it. */
async function listArchive(file: string, kind: Kind, gzipped: boolean, image: string) {
  const dockerArgs = ['run', '--rm']
  let argv: string[]

  if (kind === 'directory') {
    dockerArgs.push('-v', `${path.dirname(file)}:/restore:ro`)
    argv = ['pg_restore', '-l', `/restore/${path.basename(file)}`]
  } else {
    // pg_restore -l needs to seek, so spool the archive in rather than pipe it.
    dockerArgs.push('-i')
    argv = ['sh', '-c', 'cat > /tmp/a && exec pg_restore -l /tmp/a']
  }

  const child = track(
    spawn('docker', [...dockerArgs, image, ...argv], {
      stdio: [kind === 'directory' ? 'ignore' : 'pipe', 'inherit', 'inherit'],
    }),
  )
  const exitCode = waitForExit(child)

  if (kind !== 'directory') {
    const stages: any[] = [createReadStream(file)]
    if (gzipped) stages.push(createGunzip())
    stages.push(child.stdin!)
    try {
      // @ts-ignore — variadic pipeline stages
      await pipeline(...stages)
    } catch (err: any) {
      if (err?.code !== 'EPIPE' && err?.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw err
    }
  }

  const code = await exitCode
  if (code !== 0) fail(`pg_restore -l exited with code ${code}`)
}

runScript(main)
