/**
 * pgdocker.ts — shared plumbing for running PostgreSQL client tools out of a
 * throwaway Docker container, optionally reaching the server through an SSH
 * tunnel.
 *
 * Used by backup.ts and restore.ts. The interesting part is connect(), which
 * hides three quite different topologies behind one result:
 *
 *   - through an SSH tunnel to a remote server
 *   - direct to a remote server the container can already route to
 *   - direct to a server on this machine (localhost / a local container)
 *
 * and, for each, works out how a container should address it — which is not
 * obvious, because "localhost" means something different inside a container
 * and Docker Desktop puts containers in a VM that cannot see the host's
 * loopback at all.
 */

import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import net from 'node:net'
import { homedir } from 'node:os'
import path from 'node:path'

// ---------------------------------------------------------------- logging

let VERBOSE = false
export const setVerbose = (v: boolean) => (VERBOSE = v)
export const isVerbose = () => VERBOSE
export const log = (...a: unknown[]) => console.error('•', ...a)
export const debug = (...a: unknown[]) => VERBOSE && console.error('  ', ...a)

/** An error we produced deliberately; printed without a stack trace. */
export class ScriptError extends Error {}

export function fail(msg: string): never {
  throw new ScriptError(msg)
}

// --------------------------------------------------------------- processes

/** Children we must reap if the process dies partway through. */
const children = new Set<ReturnType<typeof spawn>>()

export function track(child: ReturnType<typeof spawn>) {
  children.add(child)
  child.once('exit', () => children.delete(child))
  return child
}

export function killAll() {
  for (const c of children) {
    try {
      c.kill('SIGTERM')
    } catch {
      /* already gone */
    }
  }
  children.clear()
}

/** Run a command to completion, capturing stdout. */
export function run(
  cmd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; stderr?: 'inherit' | 'pipe' } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  debug('$', cmd, args.join(' '))
  return new Promise((resolve, reject) => {
    const child = track(
      spawn(cmd, args, {
        env: opts.env ?? process.env,
        stdio: ['ignore', 'pipe', opts.stderr === 'inherit' ? 'inherit' : 'pipe'],
      }),
    )
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d) => (stdout += d))
    child.stderr?.on('data', (d) => (stderr += d))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

/** Wait for a spawned child, resolving to its exit code. */
export function waitForExit(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => resolve(code ?? -1))
  })
}

// ----------------------------------------------------------------- sockets

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

export function canConnect(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port })
    const done = (ok: boolean) => {
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

/**
 * Can we actually listen on this address? Under Docker Desktop the bridge
 * gateway lives inside the VM and is not assignable here, and ssh runs with
 * ExitOnForwardFailure, so an unbindable -L address would kill the tunnel.
 */
export function canBind(addr: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, addr, () => srv.close(() => resolve(true)))
  })
}

async function waitForPort(host: string, port: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await canConnect(host, port)) return
    await new Promise((r) => setTimeout(r, 150))
  }
  fail(`timed out waiting for the SSH tunnel on ${host}:${port}`)
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0'])
export const isLoopback = (host: string) => LOOPBACK.has(host.toLowerCase())

// -------------------------------------------------------------------- tty

/** Read a secret from the TTY without echoing it. */
export function promptSecret(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new ScriptError('no password given and stdin is not a TTY (use --db-password or $PGPASSWORD)'))
      return
    }
    process.stderr.write(prompt)
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.setEncoding('utf8')
    let value = ''
    const stop = () => {
      process.stdin.setRawMode(false)
      process.stdin.pause()
      process.stdin.off('data', onData)
    }
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\n' || ch === '\r' || ch === '\x04') {
          stop()
          process.stderr.write('\n')
          resolve(value)
          return
        }
        if (ch === '\x03') {
          stop()
          process.stderr.write('\n')
          reject(new ScriptError('cancelled'))
          return
        }
        if (ch === '\x7f' || ch === '\b') value = value.slice(0, -1)
        else value += ch
      }
    }
    process.stdin.on('data', onData)
  })
}

/** Ask for a typed confirmation. Returns what the user typed, trimmed. */
export function promptLine(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new ScriptError('cannot ask for confirmation: stdin is not a TTY (pass --yes to skip)'))
      return
    }
    process.stderr.write(prompt)
    process.stdin.resume()
    process.stdin.setEncoding('utf8')
    const onData = (chunk: string) => {
      process.stdin.off('data', onData)
      process.stdin.pause()
      resolve(chunk.trim())
    }
    process.stdin.on('data', onData)
  })
}

// -------------------------------------------------------------------- ssh

export type Tunnel = { port: number; stderr: () => string; close: () => void }

/**
 * Resolve --ssh-key/--pem and fail early on the two things ssh will reject
 * later anyway: a missing file, or permissions loose enough that ssh refuses
 * to load the key at all.
 */
export async function resolveIdentityFile(p: string): Promise<string> {
  const resolved = path.resolve(p.startsWith('~/') ? path.join(homedir(), p.slice(2)) : p)

  let info
  try {
    info = await stat(resolved)
  } catch {
    fail(`identity file not found: ${resolved}`)
  }
  if (!info.isFile()) fail(`identity file is not a regular file: ${resolved}`)

  // ssh rejects a private key that group or others can read.
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
    fail(
      `identity file ${resolved} is too permissive (mode ${(info.mode & 0o777).toString(8)}); ` +
        `ssh will refuse it — run: chmod 600 ${resolved}`,
    )
  }
  return resolved
}

export type SshConfig = {
  host: string
  user?: string
  port: string
  key?: string
  opts: string[]
}

/** Open `ssh -N -L …` forwards to the database. */
async function openTunnel(
  ssh: SshConfig,
  dbHost: string,
  dbPort: string,
  localPort: number,
  bindAddrs: string[],
): Promise<Tunnel> {
  const args = ['-N', '-T']
  for (const addr of bindAddrs) args.push('-L', `${addr}:${localPort}:${dbHost}:${dbPort}`)
  args.push('-p', ssh.port)
  if (ssh.key) {
    // IdentitiesOnly stops ssh from offering every key in the agent first,
    // which is what causes "Too many authentication failures" on hosts with a
    // low MaxAuthTries — common when you hand it a single .pem.
    args.push('-i', ssh.key, '-o', 'IdentitiesOnly=yes')
  }
  args.push(
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  )
  for (const o of ssh.opts) args.push('-o', o)
  args.push(ssh.user ? `${ssh.user}@${ssh.host}` : ssh.host)

  debug('$ ssh', args.join(' '))
  const child = track(spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'] }))

  let sshStderr = ''
  child.stderr?.on('data', (d) => {
    sshStderr += d
    if (VERBOSE) process.stderr.write(d)
  })

  let exited = false
  child.once('exit', () => (exited = true))
  child.once('error', (err) => {
    exited = true
    sshStderr += String(err)
  })

  try {
    await waitForPort('127.0.0.1', localPort, 20_000)
  } catch (err) {
    child.kill('SIGTERM')
    const detail = sshStderr.trim()
    fail(`could not open the SSH tunnel${detail ? `:\n${detail}` : ` (${(err as Error).message})`}`)
  }
  if (exited) fail(`ssh exited early:\n${sshStderr.trim()}`)

  return {
    port: localPort,
    // ssh reports per-channel problems here after the tunnel is up — most
    // usefully "administratively prohibited" when the server has
    // AllowTcpForwarding off, which otherwise only shows as a dropped
    // connection on the client side.
    stderr: () => sshStderr.trim(),
    close: () => {
      if (!exited) child.kill('SIGTERM')
    },
  }
}

// ----------------------------------------------------------------- docker

/** How a container should address the server, and what `docker run` needs. */
export type NetStrategy = { name: string; dockerArgs: string[]; host: string; port: number }

async function bridgeGateway(): Promise<string | undefined> {
  const { code, stdout } = await run('docker', [
    'network', 'inspect', 'bridge', '-f', '{{range .IPAM.Config}}{{.Gateway}}{{end}}',
  ])
  const gw = stdout.trim()
  return code === 0 && net.isIPv4(gw) ? gw : undefined
}

export function connectionUri(user: string, host: string, port: number, db: string) {
  // Password stays out of the URI — it travels as PGPASSWORD in the container env.
  return `postgresql://${encodeURIComponent(user)}@${host}:${port}/${encodeURIComponent(db)}`
}

/** A local PostgreSQL container we will attach the client container to. */
export type ContainerTarget = {
  name: string
  network: string
  /** Address the client container should use — DNS name, or IP on the default bridge. */
  host: string
  port: number
  /** POSTGRES_* values from the container's environment, used as defaults. */
  defaults: { user?: string; password?: string; db?: string }
}

/** Was this flag actually typed, as opposed to defaulted by parseArgs? */
export const wasPassed = (flag: string) =>
  process.argv.some((arg) => arg === `--${flag}` || arg.startsWith(`--${flag}=`))

/**
 * Look up a running PostgreSQL container so a client container can talk to it
 * directly, rather than bouncing out to a published port on the host.
 *
 * Joining the server's own network is both faster and more reliable: it needs
 * no published port, and it sidesteps the whole host.docker.internal question.
 */
export async function inspectDbContainer(name: string, portOverride?: number): Promise<ContainerTarget> {
  const fmt = [
    '{{.State.Running}}',
    '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}={{$v.IPAddress}} {{end}}',
    '{{range $p, $_ := .Config.ExposedPorts}}{{$p}} {{end}}',
    '{{range .Config.Env}}{{println .}}{{end}}',
  ].join('\n')

  const { code, stdout, stderr } = await run('docker', ['inspect', name, '-f', fmt])
  if (code !== 0) {
    fail(`no such container "${name}"${stderr.trim() ? `: ${stderr.trim().split('\n')[0]}` : ''}`)
  }

  const [running, networksLine, portsLine, ...envLines] = stdout.split('\n')
  if (running.trim() !== 'true') fail(`container "${name}" is not running`)

  const networks = networksLine
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf('=')
      return { name: pair.slice(0, i), ip: pair.slice(i + 1) }
    })
    .filter((n) => n.name !== 'none')

  if (!networks.length) fail(`container "${name}" is not attached to any docker network`)

  // Prefer a user-defined network: those provide DNS, so we can address the
  // server by container name. The default "bridge" network has no DNS, so
  // there we have to use the IP address instead.
  const chosen = networks.find((n) => n.name !== 'bridge') ?? networks[0]
  const host = chosen.name === 'bridge' ? chosen.ip : name
  if (chosen.name === 'bridge' && !chosen.ip) {
    fail(`container "${name}" is on the default bridge network but has no IP address`)
  }
  if (networks.length > 1) debug(`container is on ${networks.length} networks; using "${chosen.name}"`)

  // The port inside the network, which is not necessarily the published one.
  const exposed = portsLine
    .trim()
    .split(/\s+/)
    .filter((p) => p.endsWith('/tcp'))
    .map((p) => Number.parseInt(p, 10))
    .filter(Number.isInteger)
  const port = portOverride ?? (exposed.length === 1 ? exposed[0] : 5432)
  if (!portOverride && exposed.length && !exposed.includes(port)) {
    log(`warning: container "${name}" exposes ${exposed.join(', ')} but not ${port}; use --db-port to pick one`)
  }

  const env = new Map<string, string>()
  for (const line of envLines) {
    const i = line.indexOf('=')
    if (i > 0) env.set(line.slice(0, i), line.slice(i + 1))
  }

  return {
    name,
    network: chosen.name,
    host,
    port,
    defaults: {
      user: env.get('POSTGRES_USER'),
      password: env.get('POSTGRES_PASSWORD'),
      db: env.get('POSTGRES_DB'),
    },
  }
}

/**
 * Candidate ways for a container to reach the server, best first.
 *
 * "gateway"  host.docker.internal — reaches this machine from inside the
 *            container; the only one that works on Docker Desktop.
 * "host"     shares the host network namespace; simplest where available
 *            (plain Linux Docker), useless on Docker Desktop.
 * "direct"   the container routes to the address itself — only possible when
 *            the server is not on this machine and needs no tunnel.
 */
function candidates(mode: string, target: { host: string; port: number; onThisMachine: boolean }): NetStrategy[] {
  const gateway: NetStrategy = {
    name: 'gateway',
    dockerArgs: ['--add-host', 'host.docker.internal:host-gateway'],
    host: 'host.docker.internal',
    port: target.port,
  }
  const host: NetStrategy = {
    name: 'host',
    dockerArgs: ['--network', 'host'],
    host: target.onThisMachine ? '127.0.0.1' : target.host,
    port: target.port,
  }
  const direct: NetStrategy = { name: 'direct', dockerArgs: [], host: target.host, port: target.port }

  if (mode === 'gateway') return [gateway]
  if (mode === 'host') return [host]
  if (mode === 'direct') return [direct]
  if (mode !== 'auto') fail(`--net-mode must be auto, gateway, host or direct (got "${mode}")`)

  // On this machine the container cannot just route to the address, so it has
  // to come back in via the gateway. Elsewhere, plain routing is the direct hit.
  return target.onThisMachine ? [gateway, host] : [direct, gateway, host]
}

export type Connection = {
  /** docker run arguments that put the container on the right network. */
  dockerArgs: string[]
  /** Connection URI as seen from inside the container. */
  uri: (db: string) => string
  /** Human-readable description of where we actually connected. */
  describe: string
  serverVersionNum: number
  serverMajor: number
  close: () => void
}

/**
 * Establish a route from a throwaway container to the PostgreSQL server,
 * opening an SSH tunnel first when one is configured, then verifying the route
 * end to end with psql (which also tells us the server version).
 */
export async function connect(cfg: {
  ssh?: SshConfig
  container?: ContainerTarget
  dbHost: string
  dbPort: string
  dbName: string
  dbUser: string
  image: string
  netMode: string
  localPort?: number
  env: NodeJS.ProcessEnv
}): Promise<Connection> {
  let tunnel: Tunnel | undefined
  let target: { host: string; port: number; onThisMachine: boolean }

  if (cfg.container) {
    target = { host: cfg.container.host, port: cfg.container.port, onThisMachine: false }
  } else if (cfg.ssh) {
    const localPort = cfg.localPort ?? (await freePort())

    // Loopback always; also the Docker bridge gateway when that address exists
    // on this machine (plain Linux Docker), since containers there cannot
    // reach the host's loopback. Under Docker Desktop the gateway lives in the
    // VM and is not bindable here — host.docker.internal reaches it instead.
    const bindAddrs = ['127.0.0.1']
    if (cfg.netMode !== 'host') {
      const gw = await bridgeGateway()
      if (gw && gw !== '127.0.0.1' && (await canBind(gw, localPort))) {
        bindAddrs.push(gw)
        debug(`also binding the tunnel on the docker bridge gateway ${gw}`)
      }
    }

    log(`opening tunnel to ${cfg.dbHost}:${cfg.dbPort} via ${cfg.ssh.host}`)
    tunnel = await openTunnel(cfg.ssh, cfg.dbHost, cfg.dbPort, localPort, bindAddrs)
    target = { host: '127.0.0.1', port: localPort, onThisMachine: true }
  } else {
    target = {
      host: cfg.dbHost,
      port: Number.parseInt(cfg.dbPort, 10),
      onThisMachine: isLoopback(cfg.dbHost),
    }
  }

  try {
    log(`checking connectivity from ${cfg.image}`)
    // Joining the server container's own network is unambiguous, so there is
    // nothing to probe for — that one route either works or it is broken.
    const attempts: NetStrategy[] = cfg.container
      ? [{
          name: `container ${cfg.container.name}`,
          dockerArgs: ['--network', cfg.container.network],
          host: cfg.container.host,
          port: cfg.container.port,
        }]
      : candidates(cfg.netMode, target)
    const failures: string[] = []

    for (const s of attempts) {
      const uri = connectionUri(cfg.dbUser, s.host, s.port, cfg.dbName)
      const { code, stdout, stderr } = await run(
        'docker',
        [
          'run', '--rm', '-e', 'PGPASSWORD', ...s.dockerArgs, cfg.image,
          'psql', uri, '-tAX', '-c', "select current_setting('server_version_num')",
        ],
        { env: cfg.env },
      )

      if (code === 0) {
        debug(`network mode "${s.name}" works`)
        const versionNum = Number.parseInt(stdout.trim(), 10) || 0
        const closeTunnel = tunnel?.close
        return {
          dockerArgs: s.dockerArgs,
          uri: (db: string) => connectionUri(cfg.dbUser, s.host, s.port, db),
          describe: `${s.host}:${s.port} (${s.name}${tunnel ? ', via ssh tunnel' : ''})`,
          serverVersionNum: versionNum,
          serverMajor: Math.floor(versionNum / 10000),
          close: () => closeTunnel?.(),
        }
      }

      const why = (stderr.trim() || stdout.trim()).split('\n').slice(-3).join('\n')
      debug(`network mode "${s.name}" failed: ${why}`)
      failures.push(`  [${s.name}] ${why}`)

      // An authentication or "no such database" error is a credentials
      // problem, not a networking one — the next mode would only repeat it.
      if (/password|authentication|does not exist|role /i.test(why)) break
    }

    const sshSaid = tunnel?.stderr()
    fail(
      `could not reach the database from the container:\n${failures.join('\n')}` +
        (sshSaid
          ? `\nssh said:\n${sshSaid.split('\n').slice(-5).map((l) => `  ${l}`).join('\n')}`
          : ''),
    )
  } catch (err) {
    tunnel?.close()
    throw err
  }
}

// ------------------------------------------------------------------ misc

export function timestamp(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, '0')
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  )
}

/** Shared --ssh- --db- container flags, spread into each script's options. */
export const commonOptions = {
  'ssh-host': { type: 'string' },
  'ssh-user': { type: 'string' },
  'ssh-port': { type: 'string', default: '22' },
  'ssh-key': { type: 'string', short: 'i' },
  pem: { type: 'string' },
  'ssh-opt': { type: 'string', multiple: true, default: [] as string[] },

  'db-container': { type: 'string' },
  'db-host': { type: 'string', default: 'localhost' },
  'db-port': { type: 'string', default: '5432' },
  'db-name': { type: 'string' },
  'db-user': { type: 'string' },
  'db-password': { type: 'string' },

  'pg-version': { type: 'string', default: '14' },
  image: { type: 'string' },
  'net-mode': { type: 'string', default: 'auto' },

  'local-port': { type: 'string' },
  'dry-run': { type: 'boolean', default: false },
  verbose: { type: 'boolean', short: 'v', default: false },
  help: { type: 'boolean', short: 'h', default: false },
} as const

/** Validate and normalise the SSH flags. Returns undefined when no tunnel. */
export async function sshConfigFrom(a: Record<string, any>): Promise<SshConfig | undefined> {
  if (a.pem && a['ssh-key'] && path.resolve(a.pem) !== path.resolve(a['ssh-key'])) {
    fail('--pem and --ssh-key are aliases; pass only one')
  }
  const keyArg = a.pem ?? a['ssh-key']

  if (!a['ssh-host']) {
    if (keyArg || a['ssh-user'] || a['ssh-opt']?.length) {
      fail('SSH options were given but --ssh-host was not; add --ssh-host, or drop them to connect directly')
    }
    return undefined
  }

  return {
    host: a['ssh-host'],
    user: a['ssh-user'],
    port: a['ssh-port'],
    key: keyArg ? await resolveIdentityFile(keyArg) : undefined,
    opts: a['ssh-opt'] ?? [],
  }
}

/**
 * Resolve --db-container, if given, and let the container's own POSTGRES_*
 * environment stand in for credentials the caller did not supply. Anything
 * taken from the container is logged, so it is never a silent surprise.
 */
export async function containerTargetFrom(
  a: Record<string, any>,
  // Defaulting the database from POSTGRES_DB is a convenience when reading and
  // a hazard when writing, so restore.ts opts out and demands an explicit
  // --db-name rather than silently targeting the container's main database.
  opts: { defaultDbName?: boolean } = {},
): Promise<ContainerTarget | undefined> {
  const name = a['db-container']
  if (!name) return undefined

  if (a['ssh-host']) {
    fail('--db-container resolves against the local docker daemon, so it cannot be combined with --ssh-host')
  }
  if (wasPassed('db-host')) fail('--db-container and --db-host are alternatives; pass only one')

  const info = await inspectDbContainer(
    name,
    wasPassed('db-port') ? Number.parseInt(a['db-port'], 10) : undefined,
  )

  const taken: string[] = []
  if (!a['db-user'] && info.defaults.user) {
    a['db-user'] = info.defaults.user
    taken.push(`user=${info.defaults.user}`)
  }
  if (opts.defaultDbName && !a['db-name'] && info.defaults.db) {
    a['db-name'] = info.defaults.db
    taken.push(`db=${info.defaults.db}`)
  }
  if (!a['db-password'] && !process.env.PGPASSWORD && info.defaults.password) {
    a['db-password'] = info.defaults.password
    taken.push('password=(from POSTGRES_PASSWORD)')
  }

  log(`container "${name}" on network "${info.network}" — connecting to ${info.host}:${info.port}`)
  if (taken.length) log(`  using from its environment: ${taken.join(', ')}`)

  return info
}

/** Resolve the database password from flag, environment, or a TTY prompt. */
export async function resolvePassword(a: Record<string, any>): Promise<string> {
  if (a['db-password']) return a['db-password']
  if (process.env.PGPASSWORD) return process.env.PGPASSWORD
  if (a['dry-run']) return ''
  return promptSecret(`Password for ${a['db-user']}@${a['db-name']}: `)
}

/** Standard top-level error handling and signal cleanup for a script. */
export function runScript(main: () => Promise<void>) {
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      killAll()
      process.exit(130)
    })
  }
  main().catch((err) => {
    killAll()
    console.error(err instanceof ScriptError ? `error: ${err.message}` : err)
    process.exitCode = 1
  })
}
