import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { cuaRuntime } from '../src/computer/cua-runtime.mjs'

const exec = promisify(execFile)
const registrations = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss'
const property = (block, name, type) => block.match(new RegExp(`^[ \\t]*${name}[ \\t]+${type}[ \\t]+(.+)$`, 'imu'))?.[1].trim()
const windowsPath = path => path?.replace(/^\\\\\?\\/u, '').toLowerCase()

export async function unregisterPackedCuaGuest(work) {
  const runtimeDir = join(work, 'shell', 'computer-runtime')
  const disk = join(runtimeDir, 'runtimes', 'linux', 'wsl', 'disk')
  if (!existsSync(disk)) return false
  if (!/^ds-bot-packed-[a-z\d]{6}$/iu.test(basename(work))
    || windowsPath(dirname(work)) !== windowsPath(realpathSync.native(tmpdir()))
    || windowsPath(realpathSync.native(disk)) !== windowsPath(disk)) {
    throw new Error('The WSL disk is outside the expected packaged test directory.')
  }
  const { distro } = cuaRuntime(work, runtimeDir)
  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  const options = { windowsHide: true, timeout: 60_000, env: { ...process.env, WSLENV: '', WSL_UTF8: '1' } }
  async function findRegistration() {
    const { stdout } = await exec(join(system32, 'reg.exe'), ['query', registrations, '/s'], options)
    return stdout.split(/^HKEY_CURRENT_USER\\/mu).filter(block =>
      property(block, 'DistributionName', 'REG_SZ')?.toLowerCase() === distro
      || windowsPath(property(block, 'BasePath', 'REG_SZ')) === windowsPath(disk))
  }
  const matches = await findRegistration()
  if (matches.length === 0) return false
  if (matches.length !== 1 || property(matches[0], 'DistributionName', 'REG_SZ')?.toLowerCase() !== distro
    || property(matches[0], 'Version', 'REG_DWORD') !== '0x2'
    || windowsPath(property(matches[0], 'BasePath', 'REG_SZ')) !== windowsPath(disk)) {
    throw new Error('The WSL registration does not match the packaged test profile.')
  }
  await exec(join(system32, 'wsl.exe'), ['--unregister', distro], options)
  if ((await findRegistration()).length) throw new Error('The packaged test guest is still registered in WSL.')
  return true
}
