import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { protocol } from 'electron'
import type { Source } from './probe'

export function registerMediaProtocol(resolve: (id: string) => { source: Source; preview?: string } | undefined) {
  protocol.handle('cutline-media', async (request) => {
    const url = new URL(request.url)
    const [, id, version, extra] = url.pathname.split('/')
    if (url.hostname !== 'asset' || !id || extra !== undefined || !['original', 'preview'].includes(version)) {
      return new Response(null, { status: 404 })
    }
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 })
    const media = resolve(id)
    const file = version === 'original' ? media?.source.file : media?.preview
    if (!media || !file) return new Response(null, { status: 404 })
    const stats = await stat(file).catch(() => undefined)
    if (!stats?.isFile() || !stats.size) return new Response(null, { status: 404 })
    if (version === 'original' && (stats.mtimeMs !== media.source.identity.mtimeMs
      || stats.size !== media.source.identity.size || stats.ino !== media.source.identity.ino)) {
      return new Response(null, { status: 410 })
    }

    const size = stats.size
    const contentType = version === 'original' ? media.source.mimetype : 'video/mp4'
    const headers = new Headers({
      'Content-Type': contentType, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
    })
    const range = request.headers.get('range')
    let start = 0
    let end = size - 1
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range)
      if (match && (match[1] || match[2])) {
        start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
        end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end
      }
      if (!match || (!match[1] && !match[2]) || start > end || end >= size) {
        headers.set('Content-Range', `bytes */${size}`)
        return new Response(null, { status: 416, headers })
      }
      headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
    }
    headers.set('Content-Length', String(end - start + 1))
    const body = request.method === 'GET'
      ? Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream<Uint8Array>
      : null
    return new Response(body, { status: range ? 206 : 200, headers })
  })
}
