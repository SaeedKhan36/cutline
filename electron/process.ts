import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import path from 'node:path'

export function mediaTools(packaged = false) {
  const directory = packaged
    ? path.join(process.resourcesPath, 'media')
    : path.join(__dirname, '..', 'media-bin', `${process.platform}-${process.arch}`)
  const extension = process.platform === 'win32' ? '.exe' : ''
  function binary(name: string) {
    const bundled = path.join(directory, name + extension)
    return packaged || existsSync(bundled) ? bundled : name + extension
  }
  return { ffmpeg: binary('ffmpeg'), ffprobe: binary('ffprobe') }
}

export class Cancelled extends Error {
  constructor() {
    super('Cancelled')
  }
}

interface ProcessOptions {
  signal?: AbortSignal
  timeout?: number
  onLine?: (line: string) => void
}

export function runProcess(binary: string, args: string[], options: ProcessOptions = {}): Promise<string> {
  if (options.signal?.aborted) return Promise.reject(new Cancelled())
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const lines = options.onLine && createInterface({ input: child.stdout })
    lines && lines.on('line', options.onLine!)
    let stdout = ''
    let stderr = ''
    let failure: Error | undefined
    let killTimeout: ReturnType<typeof setTimeout> | undefined

    function stop(error: Error) {
      if (failure) return
      failure = error
      child.kill('SIGTERM')
      killTimeout = setTimeout(() => child.kill('SIGKILL'), 1800)
    }

    const abort = () => stop(new Cancelled())
    const timeout = options.timeout && setTimeout(() => stop(new Error('The operation timed out.')), options.timeout)
    options.signal?.addEventListener('abort', abort, { once: true })
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (lines) return
      stdout += chunk
      if (stdout.length > 4 * 1024 * 1024) {
        stop(new Error('The media file contains too much metadata.'))
        stdout = ''
      }
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-12000)
    })
    child.once('error', error => { failure ??= error })
    child.once('close', code => {
      if (timeout) clearTimeout(timeout)
      clearTimeout(killTimeout)
      options.signal?.removeEventListener('abort', abort)
      if (failure) reject(failure)
      else if (code === 0) resolve(stdout)
      else reject(new Error(stderr.trim() || `The media tool exited with code ${code}.`))
    })
  })
}

export const localInput = [
  '-protocol_whitelist', 'file',
  '-format_whitelist', 'mov,matroska,avi,mpegts,mpeg,asf,flv,ogg,ivf,mxf,rm,3gp,webm',
]

export function mediaPath(file: string) {
  return `file:${process.platform === 'win32' ? file.replaceAll('\\', '/') : file}`
}

export function encode(
  ffmpeg: string, args: string[], signal: AbortSignal, expected: number, progress: (fraction: number) => void,
  allowTimestampCorrection = false,
) {
  let completed = 0
  return runProcess(ffmpeg, [
    '-hide_banner', '-nostdin', '-y', '-v', 'error',
    ...(allowTimestampCorrection ? [] : ['-xerror']), '-progress', 'pipe:1', ...args,
  ], {
    signal,
    onLine(line) {
      if (!line.startsWith('out_time_us=')) return
      const time = Number(line.slice(12)) / 1_000_000
      if (!Number.isFinite(time)) return
      completed = Math.max(completed, Math.min(0.999, time / expected))
      progress(completed)
    },
  })
}
