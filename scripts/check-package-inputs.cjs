const { access } = require('node:fs/promises')
const path = require('node:path')
const { Arch } = require('builder-util')

module.exports = async function checkPackageInputs({ packager, electronPlatformName, arch }) {
  const architecture = Arch[arch]
  const platform = electronPlatformName
  const target = `${platform}-${architecture}`
  const extension = platform === 'win32' ? '.exe' : ''
  const folder = path.join(packager.projectDir, 'media-bin', target)
  const files = ['ffmpeg' + extension, 'ffprobe' + extension, 'FFmpeg-COPYING.txt', 'x264-COPYING.txt', 'zimg-COPYING.txt']
  try {
    await Promise.all(files.map(file => access(path.join(folder, file))))
  } catch {
    throw new Error(`The media tools for ${target} are missing. Run npm run media:build -- ${target}.`)
  }
}
