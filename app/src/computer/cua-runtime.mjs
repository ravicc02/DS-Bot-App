import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, statfs, unlink, writeFile } from 'node:fs/promises'
import { win32 } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { cuaGuestArchive, cuaGuestManifest, cuaGuestSetupVersion as setupVersion, openCuaGuest, openDesktopImage } from './desktop-image.mjs'

const exec = promisify(execFile)

// Match Cua's null stdin for WSL commands that don't stream input.
export function runWithoutInput(file, args, { env, windowsHide, timeout, maxBuffer, signal, encoding = 'utf8' }) {
  signal?.throwIfAborted()
  const child = spawn(file, args, { env, windowsHide, signal, stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise((resolve, reject) => {
    const start = performance.now()
    const buffers = { stdout: [], stderr: [] }
    const bytes = { stdout: 0, stderr: 0 }
    const result = () => Object.fromEntries(Object.entries(buffers).map(([name, chunks]) => {
      const buffer = Buffer.concat(chunks)
      return [name, encoding === 'buffer' ? buffer : buffer.toString(encoding)]
    }))
    let settled = false
    function finish(error) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const output = result()
      if (!error) return resolve(output)
      error.diagnostic = `${Math.round(performance.now() - start)} ms, host exit ${child.exitCode ?? child.signalCode ?? 'pending'}, output ${bytes.stdout}/${bytes.stderr} bytes`
      reject(Object.assign(error, output))
    }
    function stop(error) {
      if (settled) return
      finish(error)
      child.kill()
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const timer = setTimeout(() => stop(Object.assign(new Error('Desktop runtime command timed out.'), { killed: true })), timeout)
    for (const [name, chunks] of Object.entries(buffers)) {
      child[name].on('data', chunk => {
        bytes[name] += chunk.length
        if (bytes[name] > maxBuffer) {
          stop(Object.assign(new Error('Desktop runtime output exceeded its limit.'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }))
        } else chunks.push(chunk)
      })
      child[name].on('error', stop)
    }
    child.once('error', stop)
    child.once('close', (code, signal) => finish(code === 0 ? undefined : Object.assign(
      new Error('Desktop runtime command failed.'), { code, signal },
    )))
  })
}
const system32 = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
const wsl = win32.join(system32, 'wsl.exe')
const registry = win32.join(system32, 'reg.exe')
const powershell = win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const enableWslScript = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $wsl = Join-Path ([Environment]::SystemDirectory) 'wsl.exe'
  $installer = Start-Process -FilePath $wsl -ArgumentList '--install','--no-distribution' -Verb RunAs -WindowStyle Hidden -Wait -PassThru
  exit $installer.ExitCode
} catch {
  for ($cause = $_.Exception; $null -ne $cause; $cause = $cause.InnerException) {
    if ($cause.NativeErrorCode -eq 1223) { exit 1223 }
  }
  exit 1
}`
const registrations = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss'
export const cuaBootstrapTimeout = 5 * 60_000
export const cuaImageVerificationTimeout = 60_000
const minimumGuestSpace = 7 * 1024 ** 3
const seccompPath = '/run/cua/ds-bot-seccomp.json'
export const cuaCgroup = '/ds-bot-private-desktops'

// X can accept connections before XFCE maps the desktop, yielding a valid but black PNG.
export const desktopReady = String.raw`set -eu
tree=$(LC_ALL=C /usr/bin/xwininfo -root -tree)
windows=$(printf '%s\n' "$tree" | awk '/[(]"xfdesktop" "Xfdesktop"[)]/ { print $1 }')
for window in $windows; do
    if LC_ALL=C /usr/bin/xprop -id "$window" _NET_WM_WINDOW_TYPE | grep -q '_NET_WM_WINDOW_TYPE_DESKTOP$' &&
       LC_ALL=C /usr/bin/xwininfo -id "$window" | grep -q 'Map State: IsViewable'; then
        exit 0
    fi
done
printf 'Desktop window is not ready.\n' >&2
exit 43
`

const checkGuest = `set -eu
[ -r /etc/cua-runtime ] && [ -r /etc/wsl.conf ] || exit 41
marker=$(cat /etc/cua-runtime)
config=$(sed -n '/[^[:space:]]/p' /etc/wsl.conf)
[ "$marker" = 'cua-runtime setup ${setupVersion}' ] || exit 41
[ "$config" = '[automount]
enabled=false
mountFsTab=false
[interop]
enabled=false
appendWindowsPath=false
[boot]
systemd=false
[user]
default=root' ] || exit 41
`
const engineScript = `set -eu
mkdir -p /run/cua
exec /usr/bin/dockerd --host=unix:///run/cua/docker.sock --pidfile=/run/cua/dockerd.pid >>/var/log/dockerd.log 2>&1`
const checkSwap = `test "$(cat /sys/fs/cgroup${cuaCgroup}/memory.swap.max)" = 0 || exit 42`
const wslFailure = error => `${error.stdout ?? ''}\n${error.stderr ?? ''}`.match(/\b(?:Wsl\/[\w/]+|HCS_E_[A-Z_]+)\b/iu)?.[0]
const isWslFailure = error => Boolean(wslFailure(error))
function unavailable(cause, stage) {
  const detail = wslFailure(cause) ?? (cause.killed ? 'timeout' : Number.isInteger(cause.code) ? `exit ${cause.code}` : undefined)
  const diagnostic = [stage, cause.diagnostic, detail].filter(Boolean).join(' / ')
  return Object.assign(new Error('The private desktop runtime did not respond. Try again in a moment.', { cause }), {
    code: 'CUA_RUNTIME_UNAVAILABLE', diagnostic,
  })
}
const cgroupUnavailable = () => Object.assign(new Error('The desktop runtime does not support the required resource limits.'), { code: 'CUA_CGROUP_UNAVAILABLE' })
const stopped = () => Object.assign(new Error('Start the desktop runtime to use the private desktop.'), { code: 'CUA_RUNTIME_STOPPED' })
const invalidGuestCode = 41
const invalidConfiguration = error => error.code === invalidGuestCode && !isWslFailure(error) ? invalidGuest() : undefined
const needsWsl = () => new Error('Enable or update WSL 2 and restart this PC before starting the private desktop.')
const insufficientSpace = cause => new Error('There is not enough disk space to set up the private desktop. Free up space on the drive that stores its data, then try again.', { cause })
const invalidGuest = () => new Error('The private desktop runtime data does not match its WSL environment. Its files have been kept.')

export function cuaRuntime(bundle, home, {
  run = runWithoutInput, launch = spawn, pause = sleep, readMarker = readFile, fileStat = stat,
  makeDirectory = mkdir, writeMarker = writeFile, removeMarker = unlink, openGuest = openCuaGuest, diskSpace = statfs,
} = {}) {
  if (!win32.isAbsolute(bundle) || !win32.isAbsolute(home)) throw new Error('The private desktop runtime needs absolute paths.')
  const hash = createHash('sha256').update(home.replace(/[\\/]+$/u, '').toLowerCase()).digest('hex').slice(0, 8)
  const distro = `cua-runtime-${hash}`
  const wslHome = win32.join(home, 'runtimes', 'linux', 'wsl')
  const disk = win32.join(wslHome, 'disk')
  const provisioned = win32.join(wslHome, 'provisioned')
  const setupAttempt = win32.join(home, 'ds-bot-initializing-wsl')
  const prefix = ['--distribution', distro, '--user', 'root', '--cd', '/', '--exec']
  const dockerArgs = [...prefix, '/usr/bin/docker', '--host', 'unix:///run/cua/docker.sock']
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:CUA_|WSLENV$|DOCKER_|BUILDKIT_|CONTAINER_|CONTAINERS_|PODMAN_)/iu.test(key)))
  Object.assign(env, { CUA_HOME: home, CUA_RUNTIME_LINUX: 'builtin', CUA_RUNTIME_WINDOWS_BACKEND: 'wsl', CUA_TELEMETRY: '0', WSL_UTF8: '1' })
  const options = { env, windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024 }
  let starting
  let enabling

  async function wslReady() {
    return run(wsl, ['--version'], options).then(() => true, error => {
      if (/\/(?:WSL_E_WSL_NOT_INSTALLED|WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED|WSL_E_VIRTUAL_MACHINE_PLATFORM_REQUIRED)$/iu.test(wslFailure(error) ?? '')) return false
      if (error.killed || isWslFailure(error)) throw unavailable(error, 'wsl-version')
      return false
    })
  }
  async function runtimeFile() {
    const ready = await Promise.all([cuaGuestArchive, cuaGuestManifest].map(file =>
      fileStat(win32.join(bundle, file)).then(info => info.isFile(), () => false)))
    if (!ready.every(Boolean)) throw new Error('The bundled desktop runtime is missing. Reinstall DS Bot App.')
  }
  async function retryProbe(stage, probe, classify = () => undefined, signal) {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted()
      try { return await probe() } catch (error) {
        signal?.throwIfAborted()
        const classified = classify(error)
        if (classified) throw classified
        if (attempt >= 2) throw unavailable(error, stage)
        await pause(500 * (attempt + 1), undefined, { signal })
      }
    }
  }
  async function registered(running = false, signal) {
    const args = ['--list', running ? '--running' : '--all', '--quiet']
    const { stdout } = await retryProbe(running ? 'wsl-list-running' : 'wsl-list', () => run(wsl, args, { ...options, signal }), undefined, signal)
    return stdout.split(/\r?\n/u).some(line => line.trim().toLowerCase() === distro)
  }
  async function optionalMarker(path) {
    return readMarker(path, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  async function marker() {
    return (await optionalMarker(provisioned))?.trim()
  }
  async function ownsRegistration() {
    // A distribution name alone is not proof that it belongs to this profile.
    const { stdout } = await run(registry, ['query', registrations, '/s'], options)
    const property = (block, name, type) => block.match(new RegExp(`^[ \\t]*${name}[ \\t]+${type}[ \\t]+(.+)$`, 'imu'))?.[1].trim()
    const entries = stdout.split(/^HKEY_CURRENT_USER\\/mu)
      .filter(block => property(block, 'DistributionName', 'REG_SZ')?.toLowerCase() === distro)
    if (entries.length !== 1 || property(entries[0], 'Version', 'REG_DWORD') !== '0x2') return false
    const path = property(entries[0], 'BasePath', 'REG_SZ')?.replace(/^\\\\\?\\/u, '')
    return path?.toLowerCase() === disk.toLowerCase()
  }
  async function recordSetupAttempt() {
    await writeMarker(setupAttempt, distro, { flag: 'wx' }).catch(error => {
      if (error.code !== 'EEXIST') throw error
    })
  }
  async function finishSetupAttempt() {
    await removeMarker(setupAttempt).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  async function guest(args, overrides) {
    return run(wsl, [...prefix, ...args], { ...options, ...overrides })
  }
  async function command(args, overrides) {
    const signal = overrides?.signal
    // WSL can stall on short-lived probes. Never replay desktop input or container mutations.
    const inspect = args[1] === 'inspect' && ['container', 'volume', 'image'].includes(args[0])
    const ready = args.length === 5 && args[0] === 'exec' && /^[a-f0-9]{64}$/u.test(args[1])
      && args[2] === '/bin/sh' && args[3] === '-c' && args[4] === desktopReady
    const listVolumes = args[0] === 'volume' && args[1] === 'ls'
    const retry = Boolean(signal && (inspect || ready || listVolumes))
    const stage = ready ? 'desktop-ready' : `engine-${args[0]}${inspect ? '-inspect' : listVolumes ? '-list' : ''}`
    const callOptions = { ...options, ...(retry ? { timeout: ready ? 8_000 : 12_000 } : {}), ...overrides }
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted()
      try {
        return await run(wsl, [...dockerArgs, ...args], callOptions)
      } catch (error) {
        signal?.throwIfAborted()
        if (!error.killed && !isWslFailure(error)) throw error
        if (!retry || attempt > 0) throw unavailable(error, stage)
        await pause(250, undefined, { signal })
      }
    }
  }
  async function engine(timeout = options.timeout, signal) {
    const { stdout } = await command(['info', '--format', '{{.ID}}|{{.OSType}}|{{.Architecture}}|{{.CgroupVersion}}|{{.CgroupDriver}}|{{.MemoryLimit}}|{{.CPUCfsQuota}}|{{.PidsLimit}}|{{json .SecurityOptions}}'], { timeout, signal })
      .catch(error => {
        signal?.throwIfAborted()
        if (error.code === 'CUA_RUNTIME_UNAVAILABLE') throw error
        if (/docker (?:API|daemon) at unix:\/\/\/run\/cua\/docker\.sock/iu.test(error.stderr ?? '')) throw stopped()
        throw unavailable(error, 'engine-info')
      })
    const [id, os, arch, version, driver, memory, quota, pids, security] = stdout.trim().split('|')
    const securityOptions = security && JSON.parse(security)
    if (!id || os !== 'linux' || arch !== 'x86_64' || !Array.isArray(securityOptions)
      || !securityOptions.some(option => typeof option === 'string' && option.startsWith('name=seccomp,'))) throw invalidGuest()
    if (version !== '2' || driver !== 'cgroupfs' || [memory, quota, pids].some(value => value !== 'true')) {
      throw new Error('The desktop runtime does not support the required resource limits.')
    }
    return id
  }

  async function verify(signal, { timeout = options.timeout } = {}) {
    if (!await registered(true, signal)) throw stopped()
    if (await marker() !== setupVersion) throw invalidGuest()
    await retryProbe('guest-limits', () => guest(['/bin/sh', '-c', `${checkGuest}\n${checkSwap}`], { signal, timeout }), error =>
      invalidConfiguration(error) ?? (error.code === 42 && !isWslFailure(error) ? cgroupUnavailable() : undefined), signal)
    return retryProbe('verify-engine', () => engine(timeout, signal), error => error.code === 'CUA_RUNTIME_UNAVAILABLE' ? undefined : error, signal)
  }

  async function importGuest(report) {
    report('checking-cua-runtime-archive')
    const archive = await openGuest(bundle, { report: detail => report('checking-cua-runtime-archive', detail) })
    try {
      await makeDirectory(disk, { recursive: true })
      const { bavail, bsize } = await diskSpace(disk)
      if (bavail * bsize < minimumGuestSpace) throw insufficientSpace()
      await recordSetupAttempt()
      report('importing-cua-runtime')
      try {
        await run(wsl, ['--import', distro, disk, archive.path, '--version', '2'], { ...options, timeout: cuaBootstrapTimeout })
      } catch (cause) {
        const output = `${cause.stdout ?? ''}\n${cause.stderr ?? ''}`
        if (/0x80370102|0x80370114|0x8007019e|0x800701bc|virtualization|enable-feature/iu.test(output)) throw needsWsl()
        if (/0x80070070|ERROR_DISK_FULL|insufficient disk|not enough disk space/iu.test(output)) throw insufficientSpace(cause)
        if (cause.killed) throw new Error('Starting the desktop runtime timed out. Refresh status before trying again.', { cause })
        throw new Error('Could not import the bundled desktop runtime. Check WSL 2 and try again.', { cause })
      }
      if (!await ownsRegistration()) throw invalidGuest()
    } finally {
      await archive.close()
    }
  }

  async function checkConfiguration() {
    await retryProbe('guest-configuration', () => guest(['/bin/sh', '-c', checkGuest]), invalidConfiguration)
  }

  function launchEngine() {
    // Keep wsl.exe attached to dockerd so WSL keeps the guest alive.
    const child = launch(wsl, [...prefix, '/bin/sh', '-c', engineScript], {
      env, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let failure
    child.once('error', error => { failure = error })
    child.once('exit', (code, signal) => { failure = new Error(`Desktop service exited (${code ?? signal}).`) })
    for (const stream of [child.stdout, child.stderr]) {
      stream.resume()
      stream.unref()
    }
    child.unref()
    return () => failure
  }

  async function engineReady(timeout) {
    return engine(timeout).then(() => true, error => {
      if (['CUA_RUNTIME_STOPPED', 'CUA_RUNTIME_UNAVAILABLE'].includes(error.code)) return false
      throw error
    })
  }

  async function waitForEngine(engineFailure) {
    const deadline = performance.now() + 90_000
    let canRetry = Boolean(engineFailure)
    let remaining = deadline - performance.now()
    while (remaining > 0) {
      if (await engineReady(Math.min(3000, Math.ceil(remaining)))) return
      const cause = engineFailure?.()
      if (cause) {
        if (!canRetry) throw new Error('The desktop runtime stopped while starting. Refresh status before trying again.', { cause })
        canRetry = false
        await pause(500)
        if (await engineReady(3000)) return
        engineFailure = launchEngine()
      }
      remaining = deadline - performance.now()
      if (remaining > 0) await pause(Math.min(500, remaining))
      remaining = deadline - performance.now()
    }
    throw new Error('Starting the desktop runtime timed out. Refresh status before trying again.')
  }

  async function withInput(args, input, settings = {}, meter) {
    const task = exec(wsl, args, { ...options, ...settings })
    const transfer = pipeline(input, ...(meter ? [meter] : []), task.child.stdin, { signal: settings.signal })
    try {
      await Promise.all([task, transfer])
    } catch (error) {
      // A closed stdin can be the result of a failed engine command. Preserve its exit diagnostics.
      if (!['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code)) task.child.kill()
      try { await task } catch (commandError) {
        if (['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code)) throw commandError
      }
      throw error
    } finally {
      input.destroy()
      await transfer.catch(() => {})
    }
  }

  return {
    name: 'cua-wsl', distro, env, command, verify, seccompPath, noSwapParent: cuaCgroup,
    connect: async () => ({ binary: wsl, prefix: dockerArgs }),
    async installed() { await runtimeFile(); return wslReady() },
    async enableWsl(report = () => {}) {
      if (enabling) return enabling
      enabling = (async () => {
        if (await this.installed()) return
        report('enabling-wsl')
        await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', enableWslScript], {
          ...options, timeout: 15 * 60_000,
        }).catch(cause => {
          if (cause.code === 3010 || cause.code === 1641) throw needsWsl()
          if (cause.code === 1223) throw new Error('Windows authorization was cancelled. Retry to enable WSL 2.', { cause })
          if (cause.killed) throw new Error('Enabling WSL 2 timed out. Check Windows before trying again.', { cause })
          throw new Error('Could not enable WSL 2. Check Windows and try again.', { cause })
        })
        if (!await wslReady()) throw needsWsl()
      })()
      try { await enabling } finally { enabling = undefined }
    },
    async start(_open, report = () => {}) {
      if (starting) return starting
      starting = (async () => {
        report('checking-runtime')
        if (!await this.installed()) throw needsWsl()
        const exists = await registered()
        const saved = await marker()
        if (saved !== undefined && (saved !== setupVersion || !exists)) throw invalidGuest()
        const initialized = saved === setupVersion
        if (exists && (!initialized && await optionalMarker(setupAttempt) !== distro || !await ownsRegistration())) throw invalidGuest()
        if (initialized) await finishSetupAttempt()
        if (initialized && await verify().then(() => true, error => {
          if (['CUA_RUNTIME_STOPPED', 'CUA_CGROUP_UNAVAILABLE'].includes(error.code)) return false
          throw error
        })) return
        if (!initialized) {
          if (!exists) await importGuest(report)
          await checkConfiguration()
          await writeMarker(provisioned, setupVersion, { flag: 'wx' })
          await finishSetupAttempt()
        } else {
          await checkConfiguration()
        }
        report('starting-cua-runtime')
        // The engine can already be running when only the swap cap needs repair.
        const online = await retryProbe('starting-engine', () => engine(3000), error => error.code === 'CUA_RUNTIME_UNAVAILABLE' ? undefined : error)
          .then(() => true, error => { if (error.code === 'CUA_RUNTIME_STOPPED') return false; throw error })
        const engineFailure = online ? undefined : launchEngine()
        report('waiting-runtime')
        await waitForEngine(engineFailure)
        report('enabling-runtime-limits')
        // Docker on WSL can miss swap support on the root cgroup. Cap it on the parent instead.
        await retryProbe('setting-guest-limits', () => guest(['/bin/sh', '-c', `
mkdir -p /sys/fs/cgroup${cuaCgroup} || exit 42
(printf 0 > /sys/fs/cgroup${cuaCgroup}/memory.swap.max) || exit 42
${checkSwap}`]), error => error.code === 42 ? cgroupUnavailable() : undefined)
        await verify()
      })()
      try { await starting } finally { starting = undefined }
    },
    async importImage(imageDir, { signal, timeout, report }) {
      report?.('checking-image-archive')
      const image = await openDesktopImage(imageDir, { signal, report: detail => report?.('checking-image-archive', detail) })
      try {
        report?.('importing-image')
        let bytes = 0
        let last = 0
        const meter = new Transform({
          transform(chunk, _encoding, callback) {
            bytes += chunk.length
            // Sending the final byte does not mean the engine finished unpacking it.
            const step = Math.min(99, Math.floor(100 * bytes / image.bytes))
            if (step > last) report?.('importing-image', { step, total: 100 })
            last = step
            callback(null, chunk)
          },
        })
        await withInput([...dockerArgs, 'image', 'load', '--quiet'], image.input(), { signal, timeout }, meter)
        return image.id
      } finally {
        await image.close()
      }
    },
    async stageSeccomp(profile, signal) {
      // wsl.exe can leave a piped stdin transfer waiting for EOF. This profile is small and bundled.
      const encoded = Buffer.from(profile).toString('base64')
      await retryProbe('stage-seccomp', () => {
        const temporary = `${seccompPath}.${randomUUID()}`
        return guest(['/bin/sh', '-c', `set -eu
umask 077
trap 'rm -f -- "$1"' EXIT
printf '%s' "$3" | /usr/bin/base64 -d > "$1"
mv -f -- "$1" "$2"`, 'sh', temporary, seccompPath, encoded], { signal })
      }, error => error.killed || isWslFailure(error) ? undefined : error, signal)
    },
  }
}
