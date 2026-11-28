import { execFile, spawn } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createGzip } from 'node:zlib'
import { cuaGuestArchive, cuaGuestManifest, cuaGuestSetupVersion, desktopImageArchive, desktopImageDigest, desktopImageManifest, validImageId } from '../src/computer/desktop-image.mjs'

const exec = promisify(execFile)

export async function exportDesktopImage({ output, id }) {
  if (!validImageId(id)) throw new Error('Expected a full desktop image ID.')
  const { stdout } = await exec('docker', ['image', 'inspect', id, '--format', '{{json .}}'])
  const image = JSON.parse(stdout)
  if (image.Id !== id || image.Os !== 'linux' || image.Architecture !== 'amd64' || !image.Config?.Labels?.['io.github.qingj01.dsbot.cua-image']) {
    throw new Error('Expected a DS Bot Linux desktop image for x64.')
  }
  await exportArchive(output, desktopImageArchive, desktopImageManifest, { id }, ['image', 'save', id])
}

async function exportArchive(output, archiveName, manifestName, record, args) {
  await mkdir(output, { recursive: true })
  const staging = await mkdtemp(join(output, 'desktop-archive-'))
  try {
    const archive = join(staging, archiveName)
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
    const saved = new Promise((done, fail) => {
      child.once('error', fail)
      child.once('close', code => code === 0 ? done() : fail(new Error(`Exporting desktop archive failed (${code}).`)))
    })
    try {
      await Promise.all([saved, pipeline(child.stdout, createGzip({ level: 1 }), createWriteStream(archive))])
    } catch (error) {
      child.kill()
      await saved.catch(() => {})
      throw error
    }
    const { size } = await stat(archive)
    const metadata = await desktopImageDigest(createReadStream(archive), size)
    await writeFile(join(staging, manifestName), `${JSON.stringify({ ...record, ...metadata })}\n`)
    await rename(archive, join(output, archiveName))
    await rename(join(staging, manifestName), join(output, manifestName))
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function exportCuaGuest({ output, id }) {
  if (!validImageId(id)) throw new Error('Expected a full Cua guest build image ID.')
  const { stdout } = await exec('docker', ['create', '--platform', 'linux/amd64', id])
  const container = stdout.trim()
  if (!/^[a-f0-9]{64}$/u.test(container)) throw new Error('Unexpected Cua build container ID.')
  try {
    await exportArchive(output, cuaGuestArchive, cuaGuestManifest, { setupVersion: cuaGuestSetupVersion }, ['export', container])
  } finally {
    await exec('docker', ['rm', container])
  }
}

export async function buildCuaGuest({ context, output, base }) {
  await buildImage(output, async staging => {
    await cp(join(context, 'CuaRuntime.Dockerfile'), join(staging, 'Dockerfile'))
    await cp(base, join(staging, 'ubuntu-base.tar.gz'))
  }, exportCuaGuest)
}

export async function buildDesktopImage({ context, output, wheel, wheelName }) {
  await buildImage(output, async staging => {
    for (const file of ['Dockerfile', 'start-desktop.sh']) await cp(join(context, file), join(staging, file))
    await cp(wheel, join(staging, wheelName))
  }, exportDesktopImage)
}

async function buildImage(output, populate, exportImage) {
  await mkdir(output, { recursive: true })
  const staging = await mkdtemp(join(dirname(output), 'desktop-build-'))
  try {
    await populate(staging)
    const iid = join(staging, 'image-id')
    const build = spawn('docker', ['build', '--progress', 'plain', '--platform', 'linux/amd64', '--iidfile', iid, staging], { stdio: 'inherit', windowsHide: true })
    await new Promise((done, fail) => {
      build.once('error', fail)
      build.once('close', code => code === 0 ? done() : fail(new Error(`Building desktop image failed (${code}).`)))
    })
    await exportImage({ output, id: (await readFile(iid, 'utf8')).trim() })
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , id, output] = process.argv
  await exportDesktopImage({ id, output: resolve(output) })
}
