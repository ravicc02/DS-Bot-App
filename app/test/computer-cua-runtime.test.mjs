import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { win32 } from 'node:path'
import { test } from 'node:test'
import { cuaBootstrapTimeout, cuaRuntime, desktopReady, runWithoutInput } from '../src/computer/cua-runtime.mjs'
import { cuaGuestSetupVersion as setupVersion } from '../src/computer/desktop-image.mjs'

const home = 'C:\\Test Profile\\computer-runtime'
const disk = win32.join(home, 'runtimes', 'linux', 'wsl', 'disk')
const provisioned = win32.join(win32.dirname(disk), 'provisioned')
const setupAttempt = win32.join(home, 'ds-bot-initializing-wsl')
const bundle = 'C:\\DS Bot App\\resources\\computer\\image'
const archivePath = win32.join(bundle, 'cua-guest.tar.gz')
const fsError = code => Object.assign(new Error(code), { code })

function fixture({
  registered = false, attempted = false, basePath = disk, version = '0x2', marker,
  firstImportFails = false, registerOnFailure = false, invalidGuest = false, freeGiB = 8, corruptArchive = false, engineLaunchFailures, runCommand, runGuest,
} = {}) {
  let exists = registered
  let validGuest = registered && !invalidGuest
  let imports = 0
  let openArchives = 0
  let launches = 0
  let engineOnline = engineLaunchFailures === undefined
  const calls = []
  const files = new Map()
  const runtime = cuaRuntime(bundle, home, {
    pause: async () => {},
    launch: (_file, args, { stdio }) => {
      assert.match(args.at(-1), /dockerd/u)
      assert.deepEqual(stdio, ['ignore', 'pipe', 'pipe'])
      const child = new EventEmitter()
      const stream = () => ({ resume() {}, unref() {} })
      Object.assign(child, { stdout: stream(), stderr: stream(), unref() {} })
      if (++launches <= engineLaunchFailures) queueMicrotask(() => child.emit('exit', 1, null))
      else engineOnline = true
      return child
    },
    fileStat: async () => ({ isFile: () => true }),
    makeDirectory: async (path, options) => {
      assert.equal(path, disk)
      assert.deepEqual(options, { recursive: true })
    },
    diskSpace: async path => {
      assert.equal(path, disk)
      return { bsize: 4096, bavail: freeGiB * 1024 ** 3 / 4096 }
    },
    openGuest: async (directory, { report }) => {
      assert.equal(directory, bundle)
      if (corruptArchive) throw new Error('The bundled desktop runtime is missing or damaged.')
      report({ step: 100, total: 100 })
      openArchives++
      return { path: archivePath, close: async () => { openArchives-- } }
    },
    readMarker: async path => {
      if (!files.has(path)) throw fsError('ENOENT')
      return files.get(path)
    },
    writeMarker: async (path, value, { flag }) => {
      assert.ok([setupAttempt, provisioned].includes(path))
      assert.equal(flag, 'wx')
      if (files.has(path)) throw fsError('EEXIST')
      files.set(path, value)
    },
    removeMarker: async path => {
      assert.equal(path, setupAttempt)
      if (!files.delete(path)) throw fsError('ENOENT')
    },
    run: async (file, args, { timeout, signal }) => {
      calls.push([win32.basename(file), args[0]])
      const docker = args.indexOf('/usr/bin/docker')
      if (runCommand && docker >= 0) return runCommand(args.slice(docker + 3), { timeout, signal })
      if (runGuest && args.includes('--exec')) return runGuest(args.slice(args.indexOf('--exec') + 1), { signal })
      let stdout = ''
      if (args[0] === '--import') {
        assert.deepEqual(args, ['--import', runtime.distro, disk, archivePath, '--version', '2'])
        assert.equal(timeout, cuaBootstrapTimeout)
        assert.equal(files.get(setupAttempt), runtime.distro)
        assert.equal(openArchives, 1)
        assert.equal(exists, false)
        imports++
        if (firstImportFails && imports === 1) {
          exists = registerOnFailure
          validGuest = registerOnFailure
          throw Object.assign(new Error('timeout'), { killed: true })
        }
        exists = true
        validGuest = true
      } else if (file.endsWith('reg.exe')) {
        assert.equal(exists, true)
        stdout = [
          '', 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{test}',
          `    DistributionName    REG_SZ    ${runtime.distro}`,
          `    Version    REG_DWORD    ${version}`,
          `    BasePath    REG_SZ    ${basePath}`,
          '',
        ].join('\r\n')
      } else if (args[0] === '--list') {
        stdout = exists ? runtime.distro : ''
      } else if (args.includes('info')) {
        if (!engineOnline) throw Object.assign(fsError(1), { stderr: 'Cannot connect to the Docker daemon at unix:///run/cua/docker.sock' })
        stdout = 'engine-id|linux|x86_64|2|cgroupfs|true|true|true|["name=seccomp,profile=builtin"]'
      } else if (args.at(-1).includes('/etc/cua-runtime') && !validGuest) {
        throw fsError(41)
      }
      return { stdout }
    },
  })
  if (attempted) files.set(setupAttempt, runtime.distro)
  if (marker !== undefined) files.set(provisioned, marker)
  return { runtime, calls, files, imports: () => imports, openArchives: () => openArchives, launches: () => launches }
}

test('Seccomp staging retries transient WSL failures using an atomic write without piped stdin', async () => {
  const signal = new AbortController().signal
  const profile = '{"defaultAction":"SCMP_ACT_ERRNO"}'
  const temporary = []
  const { runtime } = fixture({ runGuest: async (args, options) => {
    assert.equal(options.signal, signal)
    assert.deepEqual(args.slice(0, 2), ['/bin/sh', '-c'])
    assert.match(args[2], /base64 -d/u)
    assert.match(args[2], /mv -f/u)
    const [, , , , partial, destination, encoded] = args
    assert.equal(destination, '/run/cua/ds-bot-seccomp.json')
    assert.ok(partial.startsWith(`${destination}.`))
    assert.equal(Buffer.from(encoded, 'base64').toString(), profile)
    temporary.push(partial)
    if (temporary.length === 1) throw Object.assign(new Error('timeout'), { killed: true })
    return { stdout: '' }
  } })
  await runtime.stageSeccomp(profile, signal)
  assert.equal(new Set(temporary).size, 2)
})

test('Desktop runtime commands get null stdin and preserve binary output', async () => {
  const options = { timeout: 5000, maxBuffer: 256, encoding: 'buffer' }
  const args = ['-e', `const fs = require('node:fs');
    if (fs.readFileSync(0).length || fs.fstatSync(0).isFIFO()) process.exit(1);
    process.stdout.write(Buffer.from([0, 255]));`]
  assert.deepEqual(await runWithoutInput(process.execPath, args, options), {
    stdout: Buffer.from([0, 255]), stderr: Buffer.alloc(0),
  })
})

test('Desktop runtime commands bound pipe waits and report whether the host exited', async () => {
  const args = ['-e', 'setInterval(() => {}, 1000)']
  await assert.rejects(runWithoutInput(process.execPath, args, { timeout: 100, maxBuffer: 256 }), error => {
    assert.equal(error.killed, true)
    assert.match(error.diagnostic, /ms, host exit pending, output 0\/0 bytes/u)
    return true
  })
})

test('Cua retries a WSL timeout during a cancellable inspect', async () => {
  const calls = []
  const signal = new AbortController().signal
  const { runtime } = fixture({ runCommand(args, options) {
    calls.push([args, options])
    if (calls.length === 1) throw Object.assign(new Error('WSL timeout'), { killed: true })
    return { stdout: 'validated container' }
  } })
  const args = ['container', 'inspect', 'desktop']
  assert.deepEqual(await runtime.command(args, { signal }), { stdout: 'validated container' })
  assert.deepEqual(calls, Array(2).fill([args, { timeout: 12_000, signal }]))
})

test('Cua retries the fixed desktop readiness probe after a WSL timeout', async () => {
  const args = ['exec', 'a'.repeat(64), '/bin/sh', '-c', desktopReady]
  const signal = new AbortController().signal
  const calls = []
  const { runtime } = fixture({ runCommand(command, options) {
    calls.push([command, options])
    if (calls.length === 1) throw Object.assign(new Error('WSL timeout'), { killed: true })
    return { stdout: '' }
  } })
  assert.deepEqual(await runtime.command(args, { signal }), { stdout: '' })
  assert.deepEqual(calls, Array(2).fill([args, { timeout: 8_000, signal }]))
})

test('Cua passes through a desktop that has not loaded and cancels probe retries', async () => {
  const args = ['exec', 'a'.repeat(64), '/bin/sh', '-c', desktopReady]
  const controller = new AbortController()
  const notReady = Object.assign(fsError(43), { stderr: 'Desktop window is not ready.\n' })
  const cancelled = new Error('Lease expired')
  let calls = 0
  const { runtime } = fixture({ runCommand() {
    if (++calls === 1) throw notReady
    controller.abort(cancelled)
    throw Object.assign(new Error('WSL timeout'), { killed: true })
  } })
  await assert.rejects(runtime.command(args, { signal: controller.signal }), error => error === notReady)
  await assert.rejects(runtime.command(args, { signal: controller.signal }), error => error === cancelled)
  assert.equal(calls, 2)
})

test('Cua preserves cancellation and does not retry input or an inspect rejected by Docker', async () => {
  const controller = new AbortController()
  const timeout = Object.assign(new Error('WSL timeout'), { killed: true })
  const missing = fsError(1)
  const commands = []
  const { runtime } = fixture({ runCommand(args) {
    commands.push(args)
    if (args.at(-1) === 'cancelled') controller.abort(new Error('Lease expired'))
    if (args.at(-1) === 'missing') throw missing
    throw timeout
  } })
  const input = ['exec', 'desktop', 'input']
  const inspect = ['container', 'inspect', 'missing']
  const aborted = ['volume', 'inspect', 'cancelled']
  await assert.rejects(runtime.command(input, { signal: controller.signal }), { code: 'CUA_RUNTIME_UNAVAILABLE' })
  await assert.rejects(runtime.command(inspect, { signal: controller.signal }), error => error === missing)
  await assert.rejects(runtime.command(aborted, { signal: controller.signal }), /Lease expired/u)
  assert.deepEqual(commands, [input, inspect, aborted])
})

test('Cua verifies and imports the bundled archive into an owned WSL 2 distribution', async () => {
  const { runtime, calls, files, imports, openArchives } = fixture({ basePath: `\\\\?\\${disk}` })
  const phases = []
  await runtime.start(undefined, (phase, detail) => phases.push([phase, detail?.step]))
  assert.deepEqual(phases, [
    ['checking-runtime', undefined], ['checking-cua-runtime-archive', undefined], ['checking-cua-runtime-archive', 100],
    ['importing-cua-runtime', undefined], ['starting-cua-runtime', undefined], ['waiting-runtime', undefined],
    ['enabling-runtime-limits', undefined],
  ])
  assert.equal(imports(), 1)
  assert.ok(calls.some(([file]) => file === 'reg.exe'))
  assert.equal(files.get(provisioned), setupVersion)
  assert.equal(files.has(setupAttempt), false)
  assert.equal(openArchives(), 0)
})

for (const registerOnFailure of [false, true]) {
  test(`Cua retries a timed-out import ${registerOnFailure ? 'with' : 'without'} an existing registration`, async () => {
    const { runtime, files, imports, openArchives } = fixture({ firstImportFails: true, registerOnFailure })
    await assert.rejects(runtime.start(), /timed out/u)
    assert.equal(files.get(setupAttempt), runtime.distro)
    assert.equal(openArchives(), 0)
    await runtime.start()
    assert.equal(imports(), registerOnFailure ? 1 : 2)
    assert.equal(files.get(provisioned), setupVersion)
    assert.equal(files.has(setupAttempt), false)
  })
}

test('An initialized Cua guest starts without reopening the bundled archive', async () => {
  const { runtime, calls, files, imports } = fixture({ registered: true, marker: setupVersion, attempted: true, corruptArchive: true })
  await runtime.start()
  assert.equal(imports(), 0)
  assert.ok(calls.some(([file]) => file === 'reg.exe'))
  assert.equal(files.has(setupAttempt), false)
})

for (const [name, options] of [
  ['no setup journal', {}],
  ['a different WSL disk', { marker: setupVersion, basePath: 'D:\\another-profile\\disk' }],
  ['a WSL 1 disk', { attempted: true, version: '0x1' }],
  ['a different setup version', { attempted: true, marker: '2' }],
  ['an invalid guest setup marker', { attempted: true, invalidGuest: true }],
]) {
  test(`Cua preserves a registered distribution with ${name}`, async () => {
    const { runtime, files, imports } = fixture({ registered: true, ...options })
    await assert.rejects(runtime.start(), /Its files have been kept/u)
    assert.equal(imports(), 0)
    assert.equal(files.get(provisioned), options.marker)
  })
}

for (const [name, options, message] of [
  ['insufficient disk space', { freeGiB: 3 }, /not enough disk space/u],
  ['a corrupt archive', { corruptArchive: true }, /missing or damaged/u],
]) {
  test(`Cua does not start an import with ${name}`, async () => {
    const { runtime, files, imports, openArchives } = fixture(options)
    await assert.rejects(runtime.start(), message)
    assert.equal(imports(), 0)
    assert.equal(openArchives(), 0)
    assert.equal(files.size, 0)
  })
}

for (const engineLaunchFailures of [1, 2]) {
  test(`Cua retries only once when the desktop service exits while starting (${engineLaunchFailures} exits)`, async () => {
    const { runtime, files, imports, launches } = fixture({ engineLaunchFailures })
    if (engineLaunchFailures === 1) await runtime.start()
    else await assert.rejects(runtime.start(), error => /stopped while starting/u.test(error.message) && error.cause?.message === 'Desktop service exited (1).')
    assert.equal(launches(), 2)
    assert.equal(imports(), 1)
    assert.equal(files.get(provisioned), setupVersion)
  })
}

function wslSetupFixture({ installed = false, installationError, versionReadyAfterInstall = true } = {}) {
  const reports = []
  let installs = 0
  const runtime = cuaRuntime(bundle, home, {
    fileStat: async () => ({ isFile: () => true }),
    run: async (file, args) => {
      if (win32.basename(file) === 'wsl.exe') {
        assert.deepEqual(args, ['--version'])
        if (!installed) throw Object.assign(fsError(1), { stderr: 'Error code: Wsl/WSL_E_WSL_NOT_INSTALLED' })
      } else {
        assert.equal(win32.basename(file), 'powershell.exe')
        assert.match(args.at(-1), /--install','--no-distribution.*-Verb RunAs/u)
        installs++
        if (installationError) throw fsError(installationError)
        installed = versionReadyAfterInstall
      }
      return { stdout: '' }
    },
  })
  return { installed: () => runtime.installed(), enable: () => runtime.enableWsl(phase => reports.push(phase)), installs: () => installs, reports }
}

test('missing WSL is detected and installed once with Windows authorization', async () => {
  const ready = wslSetupFixture({ installed: true })
  await ready.enable()
  assert.equal(ready.installs(), 0)

  const missing = wslSetupFixture()
  assert.equal(await missing.installed(), false)
  await Promise.all([missing.enable(), missing.enable()])
  assert.equal(await missing.installed(), true)
  assert.equal(missing.installs(), 1)
  assert.deepEqual(missing.reports, ['enabling-wsl'])
})

test('WSL installation reports cancellation and a required restart', async () => {
  await assert.rejects(wslSetupFixture({ installationError: 1223 }).enable(), /authorization was cancelled/u)
  await assert.rejects(wslSetupFixture({ installationError: 3010 }).enable(), /restart this PC/u)
  await assert.rejects(wslSetupFixture({ versionReadyAfterInstall: false }).enable(), /restart this PC/u)
})
