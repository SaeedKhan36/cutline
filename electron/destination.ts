import { lstat, link, open, realpath, rename, stat, statfs, unlink } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import path from 'node:path'
import { runProcess } from './process'
import type { Source } from './probe'

const fatLimit = 4_294_967_295

function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code
}

async function existing(file: string) {
  try {
    return await lstat(file)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  }
}

function sameFile(left: Stats, right: Stats) {
  return left.ino !== 0 && left.dev === right.dev && left.ino === right.ino
}

function sameVersion(left: Stats, right: Stats) {
  return sameFile(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs
}

async function volumeInfo(folder: string) {
  if (process.platform === 'darwin') {
    const info = await runProcess('/usr/sbin/diskutil', ['info', '-plist', folder], { timeout: 3000 })
    const isFat = /<key>FileSystemPersonality<\/key>\s*<string>MS-DOS FAT(?:12|16|32)?<\/string>/i.test(info)
      || /<key>FilesystemType<\/key>\s*<string>msdos<\/string>/i.test(info)
    const removable = /<key>(?:RemovableMedia|Ejectable)<\/key>\s*<true\s*\/>/i.test(info)
      || /<key>Internal<\/key>\s*<false\s*\/>/i.test(info)
    return { isFat, removable }
  }

  if (process.platform === 'win32') {
    const drive = path.parse(folder).root
    if (!/^[a-z]:\\$/i.test(drive)) return { isFat: false, removable: false }
    // The only interpolated value is a validated drive letter from the chosen path.
    const script = `$d = [IO.DriveInfo]::new('${drive[0]}'); @{ fs = $d.DriveFormat; removable = ($d.DriveType -eq 'Removable') } | ConvertTo-Json -Compress`
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const result = await runProcess(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
    ], { timeout: 4500 })
    const disk = JSON.parse(result)
    return { isFat: /^(FAT|FAT32)$/i.test(disk.fs), removable: disk.removable === true }
  }

  return { isFat: false, removable: false }
}

export async function prepareDestination(selectedFile: string, sources: Source[], estimate?: number) {
  const folder = await realpath(path.dirname(selectedFile)).catch(() => {
    throw new Error('The export folder is unavailable. Reconnect the drive or choose another folder.')
  })
  const file = path.join(folder, path.basename(selectedFile))
  const previous = await existing(file)
  if (previous && !previous.isFile()) throw new Error('Choose a filename that points to a regular file.')
  for (const source of sources) {
    const sourceNow = await stat(source.file).catch(() => undefined)
    if (!sourceNow || !sameVersion(source.identity, sourceNow)) {
      throw new Error(`“${source.clip.name}” changed or is unavailable. Open it again before exporting.`)
    }
    if (file === source.file || (previous && sameFile(previous, sourceNow))) {
      throw new Error('Choose a different filename. That file is one of the original videos.')
    }
  }

  const [volume, disk] = await Promise.all([
    volumeInfo(folder).catch(() => ({ isFat: false, removable: false })),
    statfs(folder).catch(() => undefined),
  ])
  if (volume.isFat && estimate && estimate > fatLimit) {
    throw new Error('This FAT32 drive cannot store a file over 4 GB. Choose another drive or folder.')
  }
  if (disk && disk.bavail * disk.bsize < (estimate ?? 64 * 1024)) {
    throw new Error('This destination does not have enough free space for the export.')
  }

  return { file, folder, previous, ...volume }
}

export async function publishOutput(part: string, output: Awaited<ReturnType<typeof prepareDestination>>) {
  const { file, previous, isFat } = output
  const handle = await open(part, 'r+')
  try {
    if (isFat && (await handle.stat()).size > fatLimit) {
      throw new Error('This FAT32 drive cannot store a file over 4 GB. Choose another drive or folder.')
    }
    await handle.sync()
  } finally {
    await handle.close()
  }

  if (previous) {
    const current = await existing(file)
    if (!current || !sameVersion(previous, current)) {
      throw new Error('The destination file changed during export. Choose a new filename.')
    }
    await rename(part, file)
    return
  }

  try {
    await link(part, file)
    // The caller removes the temporary name after publishing the hard link.
    return
  } catch (error) {
    if (errorCode(error) === 'EEXIST') throw new Error('A file with that name appeared during export. Choose a new filename.')
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EINVAL', 'UNKNOWN'].includes(errorCode(error) ?? '')) throw error
  }

  // FAT and exFAT have no hard links. Reserve the path exclusively before renaming.
  const reservation = await open(file, 'wx').catch(error => {
    if (errorCode(error) === 'EEXIST') throw new Error('A file with that name appeared during export. Choose a new filename.')
    throw error
  })
  const reserved = await reservation.stat()
  await reservation.close()
  try {
    const current = await existing(file)
    if (!current || !sameVersion(reserved, current)) throw new Error('The destination file changed during export. Choose a new filename.')
    await rename(part, file)
  } catch (error) {
    const current = await existing(file).catch(() => undefined)
    if (current && sameVersion(current, reserved)) await unlink(file).catch(() => {})
    throw error
  }
}

export function exportError(error: unknown, isFat?: boolean) {
  const message = error instanceof Error ? error.message : 'An error interrupted the export.'
  if (/EFBIG|File too large/i.test(message) || (isFat && /error writing|I\/O error/i.test(message))) {
    return new Error('The destination may have a 4 GB file limit. Choose another drive or folder.')
  }
  if (/ENOSPC|No space left|disk full/i.test(message)) return new Error('The destination ran out of space during export.')
  if (/EACCES|Permission denied|EROFS|Read-only|EPERM/i.test(message)) return new Error('The destination could not be written. Choose a writable folder or drive.')
  if (/ENODEV|EIO|I\/O error|ENXIO|ENOENT|No such file or directory/i.test(message)) {
    return new Error('A file or drive became unavailable. Check the original videos and the export destination.')
  }
  return new Error(message)
}
