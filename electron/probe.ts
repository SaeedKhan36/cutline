import type { Stats } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { localInput, mediaPath, runProcess } from './process'
import type { Clip } from '../src/contracts'

type Stream = {
  index: number
  codec_type: string
  codec_name?: string
  codec_tag_string?: string
  profile?: string
  level?: number
  pix_fmt?: string
  width?: number
  height?: number
  sample_aspect_ratio?: string
  avg_frame_rate?: string
  r_frame_rate?: string
  time_base?: string
  field_order?: string
  color_range?: string
  color_space?: string
  color_transfer?: string
  color_primaries?: string
  channels?: number
  channel_layout?: string
  sample_rate?: string
  sample_fmt?: string
  start_time?: string
  duration?: string
  extradata_hash?: string
  disposition?: { attached_pic?: number }
  side_data_list?: { rotation?: number; displaymatrix?: string }[]
}

type Probe = {
  streams: Stream[]
  format: { duration?: string; start_time?: string; format_name?: string; bit_rate?: string }
}

export interface Source {
  clip: Clip
  file: string
  video: Stream
  audio?: Stream
  timelineStart: number
  identity: Stats
  compatibleSignature?: string
  mimetype: string
}

export const extensions = ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'mpg', 'mpeg', 'ts', 'm2ts', 'mts', 'wmv', 'asf', 'flv', '3gp', 'ogv', 'mxf']

const mime: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska',
  webm: 'video/webm', avi: 'video/x-msvideo', ogv: 'video/ogg', mpeg: 'video/mpeg', mpg: 'video/mpeg',
}

function ratio(value?: string) {
  const [a, b] = (value ?? '').split(/[/:]/).map(Number)
  return a > 0 && b > 0 ? a / b : 0
}

export async function inspect(ffprobe: string, file: string, signal?: AbortSignal, internal = false): Promise<Probe> {
  const whitelist = internal ? ['-protocol_whitelist', 'file'] : localInput
  const result = await runProcess(ffprobe, [
    '-v', 'error', ...whitelist, '-show_streams', '-show_format', '-show_data_hash', 'sha256',
    '-of', 'json', '-i', mediaPath(file),
  ], { signal, timeout: 45_000 })
  return JSON.parse(result)
}

export async function probeSource(ffprobe: string, input: string, signal: AbortSignal): Promise<Source> {
  const name = path.basename(input)
  const extension = path.extname(name).slice(1).toLowerCase()
  const file = await realpath(input)
  const identity = await stat(file)
  if (!identity.isFile() || identity.size === 0) throw new Error('Choose a readable video file.')
  const { streams, format } = await inspect(ffprobe, file, signal)
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic)
  const audio = streams.find(stream => stream.codec_type === 'audio')
  const duration = Number(video?.duration) || Number(format.duration)
  if (!video?.width || !video.height || !Number.isFinite(duration) || duration <= 0) {
    throw new Error('This file has no video track with a readable duration.')
  }
  const display = video.side_data_list?.find(side => side.displaymatrix)
  const rotation = display?.rotation ?? 0
  const quarterTurn = Math.abs(rotation % 180) > 45
  const aspect = ratio(video.sample_aspect_ratio) || 1
  const width = Math.max(1, Math.round(video.width * aspect))
  const fps = ratio(video.avg_frame_rate) || ratio(video.r_frame_rate)
  const canFastCut = ['mp4', 'm4v', 'mov'].includes(extension)
    && Boolean(format.format_name?.includes('mov'))
    && ['h264', 'hevc'].includes(video.codec_name ?? '')
    && (!audio || audio.codec_name === 'aac')
  const id = randomUUID()
  const aligned = [format, video, ...(audio ? [audio] : [])].every(item => Math.abs(Number(item.start_time ?? 0)) < 0.04)
  const lengthsMatch = [format, ...(audio ? [audio] : [])].every(item => Math.abs(Number(item.duration) - duration) < 0.06)
  const simpleLayout = streams[0] === video && streams.length === (audio ? 2 : 1)
  const compatibleSignature = canFastCut && aligned && lengthsMatch && simpleLayout && video.extradata_hash
    && (!audio || audio.extradata_hash)
    ? JSON.stringify([
      video.codec_name, video.codec_tag_string, video.profile, video.level, video.extradata_hash,
      video.width, video.height, video.pix_fmt, video.sample_aspect_ratio, video.r_frame_rate,
      video.time_base, video.field_order, video.color_space, video.color_range, video.color_primaries,
      video.color_transfer, display?.displaymatrix, audio?.codec_name, audio?.extradata_hash,
      audio?.sample_rate, audio?.channels, audio?.channel_layout, audio?.sample_fmt, audio?.time_base,
    ])
    : undefined
  return {
    clip: {
      id, name, duration, width: quarterTurn ? video.height : width,
      height: quarterTurn ? width : video.height, fps, size: identity.size,
      videoCodec: video.codec_name ?? 'video', hasAudio: Boolean(audio), canFastCut,
      previewUrl: `cutline-media://asset/${id}/original`,
    },
    file, identity, timelineStart: Number(format.start_time) || 0, video, audio, compatibleSignature, mimetype: mime[extension] ?? 'application/octet-stream',
  }
}

export function modeForMerge(sources: Source[]): 'fast' | 'precise' {
  const signature = sources[0]?.compatibleSignature
  return signature && sources.every(source => source.compatibleSignature === signature && !/[\r\n]/.test(source.file))
    ? 'fast'
    : 'precise'
}

export async function nearbyKeyframe(ffprobe: string, source: Source, start: number, end: number, signal: AbortSignal) {
  if (start <= 0) return 0
  const absoluteStart = Math.max(0, start + source.timelineStart)
  const result = await runProcess(ffprobe, [
    '-v', 'error', ...localInput, '-select_streams', String(source.video.index),
    '-read_intervals', `${absoluteStart.toFixed(6)}%+#512`, '-show_packets',
    '-show_entries', 'packet=pts_time,flags', '-of', 'json', '-i', mediaPath(source.file),
  ], { signal, timeout: 15_000 })
  const { packets } = JSON.parse(result) as { packets?: { flags?: string; pts_time?: string }[] }
  let best = start
  let distance = Infinity
  for (const packet of packets ?? []) {
    if (!packet.flags?.startsWith('K')) continue
    const seconds = Math.max(0, Number(packet.pts_time) - source.timelineStart)
    const delta = Math.abs(seconds - start)
    if (!Number.isFinite(seconds) || seconds >= end - 0.001 || delta >= distance) continue
    best = seconds
    distance = delta
  }
  return best
}
