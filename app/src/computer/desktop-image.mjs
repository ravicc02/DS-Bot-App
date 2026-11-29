import { createHash } from 'node:crypto'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'

export const desktopImageArchive = 'desktop.tar.gz'
export const desktopImageManifest = 'desktop.json'
export const cuaGuestArchive = 'cua-guest.tar.gz'
export const cuaGuestManifest = 'cua-guest.json'
export const cuaGuestSetupVersion = '3'
export const validImageId = id => typeof id === 'string' && /^sha256:[a-f0-9]{64}$/u.test(id)

export async function desktopImageDigest(input, size, report, signal) {
  const hash = createHash('sha256')
  let bytes = 0
  let last = 0
  for await (const chunk of input) {
    signal?.throwIfAborted()
    hash.update(chunk)
    bytes += chunk.length
    const step = Math.min(100, Math.floor(100 * bytes / size))
    if (step > last) report?.({ step, total: 100 })
    last = step
  }
  return { bytes, sha256: hash.digest('hex') }
}

export async function openDesktopImage(directory, { report, signal } = {}) {
  return openArchive(directory, desktopImageArchive, desktopImageManifest,
    record => validImageId(record.id), 'The bundled private desktop image is missing or damaged. Reinstall DS Bot App.', { report, signal })
}

export async function openCuaGuest(directory, { report, signal } = {}) {
  return openArchive(directory, cuaGuestArchive, cuaGuestManifest, record => record.setupVersion === cuaGuestSetupVersion,
    'The bundled desktop runtime is missing or damaged. Reinstall DS Bot App.', { report, signal })
}

async function openArchive(directory, archive, manifest, valid, message, { report, signal }) {
  let file
  try {
    const record = JSON.parse(await readFile(join(directory, manifest), 'utf8'))
    const { bytes, sha256 } = record
    if (!valid(record) || !Number.isSafeInteger(bytes) || bytes <= 0 || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256)) {
      throw new Error('Invalid desktop image manifest.')
    }
    const path = join(directory, archive)
    file = await open(path, 'r')
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== bytes) throw new Error('Unexpected desktop archive size.')
    const input = () => Readable.from(readArchive(file, bytes, signal), { objectMode: false, signal })
    const actual = await desktopImageDigest(input(), bytes, report, signal)
    if (actual.bytes !== bytes || actual.sha256 !== sha256) throw new Error('Unexpected desktop archive checksum.')
    return { id: record.id, path, bytes, input, close: () => file.close() }
  } catch (cause) {
    await file?.close()
    signal?.throwIfAborted()
    throw new Error(message, { cause })
  }
}

// Cancellation of one reader must not close the verified archive's shared handle.
async function* readArchive(file, size, signal) {
  let position = 0
  while (position < size) {
    signal?.throwIfAborted()
    const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, size - position))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position)
    if (bytesRead === 0) throw new Error('Unexpected end of desktop archive.')
    position += bytesRead
    yield buffer.subarray(0, bytesRead)
  }
}
