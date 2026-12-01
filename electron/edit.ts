import { mkdtemp, open, rm, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { Cancelled, encode, localInput, mediaPath, mediaTools } from './process'
import { inspect, modeForMerge, nearbyKeyframe, type Source } from './probe'
import { exportError, prepareDestination, publishOutput } from './destination'
import type { ExportProgress, ExportRequest, ExportResult } from '../src/contracts'

type Tools = ReturnType<typeof mediaTools>
type Notify = (progress: ExportProgress) => void
interface Segment { source: Source; start: number; duration: number }

const mp4 = ['-movflags', '+faststart', '-f', 'mp4']
const cleanMetadata = ['-map_metadata', '-1', '-map_chapters', '-1', '-sn', '-dn']
const h264 = ['-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p']
const aac = ['-c:a', 'aac', '-b:a', '192k']
const sdrTags = 'setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709'
const threads = Math.max(1, Math.min(8, os.availableParallelism()))
const time = (seconds: number) => seconds.toFixed(6)

function dimensions(source: Source, limit = 4096) {
  const { width, height } = source.clip
  const scale = Math.min(1, limit / Math.max(width, height))
  const even = (value: number) => Math.max(2, Math.round(value * scale / 2) * 2)
  return [even(width), even(height)]
}

function toneMap(source: Source) {
  const transfer = source.video.color_transfer
  if (transfer !== 'smpte2084' && transfer !== 'arib-std-b67') return []
  const peak = transfer === 'smpte2084' ? '10' : '5'
  return [
    `zscale=pin=bt2020:min=bt2020nc:tin=${transfer}:t=linear:m=gbr:npl=100`,
    'format=gbrpf32le',
    'zscale=p=bt709',
    `tonemap=mobius:desat=2:peak=${peak}`,
    'zscale=t=bt709:m=bt709:r=limited',
    'format=yuv420p',
  ]
}

function videoFilter(source: Source, width: number, height: number, fps?: number, duration?: number) {
  const reformat = source.video.field_order && !['progressive', 'unknown'].includes(source.video.field_order)
    ? ['bwdif=mode=send_frame:deint=interlaced']
    : []
  const size = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1:flags=lanczos:out_color_matrix=bt709:out_range=tv`
  return [
    ...reformat, ...toneMap(source), size,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`, 'setsar=1',
    ...(fps ? [`fps=${fps}`] : []),
    ...(duration ? [`tpad=stop_mode=clone:stop_duration=${time(duration)}`] : []),
    'format=yuv420p', sdrTags,
  ].join(',')
}

function videoInput(segment: Segment) {
  return ['-threads', String(threads), '-ss', time(segment.start), ...localInput, '-i', mediaPath(segment.source.file)]
}

function audioFilter() {
  return 'aresample=48000:async=1:first_pts=0,apad'
}

async function concatList(directory: string, files: string[], durations?: number[]) {
  const file = path.join(directory, 'clips.ffconcat')
  const entries = files.flatMap((input, index) => {
    const entry = `file '${mediaPath(input).replaceAll("'", "'\\''")}'`
    return durations ? [entry, `duration ${time(durations[index])}`] : [entry]
  })
  await writeFile(file, ['ffconcat version 1.0', ...entries, ''].join('\n'), { mode: 0o600 })
  return file
}

function concatInput(file: string, preserveParameters = false) {
  return [
    '-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file',
    ...(preserveParameters ? ['-auto_convert', '0'] : []), '-i', mediaPath(file),
  ]
}

function commonOutput() {
  return [...cleanMetadata, '-threads:v', String(threads), '-max_muxing_queue_size', '2048']
}

function encodeSingle(tools: Tools, segment: Segment, output: string, signal: AbortSignal, progress: (fraction: number) => void) {
  const { source, duration } = segment
  const [width, height] = dimensions(source, 8192)
  return encode(tools.ffmpeg, [
    '-filter_threads', '2', ...videoInput(segment), '-t', time(duration),
    '-map', `0:${source.video.index}`,
    ...(source.audio ? ['-map', `0:${source.audio.index}`, '-af', audioFilter(), ...aac, '-ac', '2', '-ar', '48000'] : ['-an']),
    '-vf', videoFilter(source, width, height), '-fps_mode', 'vfr',
    ...h264, ...commonOutput(), ...mp4, mediaPath(output),
  ], signal, duration, progress)
}

async function encodeJoin(
  tools: Tools, segments: Segment[], workspace: string, output: string, signal: AbortSignal, show: Notify, cutting: boolean,
) {
  const first = segments[0].source
  const [width, height] = dimensions(first, cutting ? 8192 : 1920)
  const fps = cutting && first.clip.fps >= 1 ? Math.min(240, first.clip.fps) : 30
  const timescale = '120000'
  const anyAudio = segments.some(({ source }) => source.audio)
  const total = segments.reduce((sum, segment) => sum + segment.duration, 0)
  const parts: string[] = []
  const roundedDurations: number[] = []
  let done = 0
  for (const [index, segment] of segments.entries()) {
    const { source, duration } = segment
    const file = path.join(workspace, `segment-${index}.mov`)
    const rounded = Math.max(1, Math.round(duration * fps)) / fps
    const audioMap = source.audio ? `0:${source.audio.index}` : '1:a:0'
    const detail = cutting ? `Encoding kept section ${index + 1} of ${segments.length}` : `Encoding clip ${index + 1} of ${segments.length}`
    const progress = (fraction: number) => show({ stage: 'encode', fraction: 0.03 + 0.86 * (done + duration * fraction) / total, detail })
    progress(0)
    await encode(tools.ffmpeg, [
      '-filter_threads', '2', ...videoInput(segment),
      ...(anyAudio && !source.audio ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'] : []),
      '-t', time(rounded), '-map', `0:${source.video.index}`,
      ...(anyAudio ? ['-map', audioMap, '-af', audioFilter(), '-c:a', 'pcm_s16le', '-ac', '2', '-ar', '48000'] : ['-an']),
      '-vf', videoFilter(source, width, height, fps, duration), ...h264,
      ...commonOutput(), '-video_track_timescale', timescale, '-f', 'mov', mediaPath(file),
    ], signal, duration, progress)
    parts.push(file)
    roundedDurations.push(rounded)
    done += duration
  }
  const list = await concatList(workspace, parts, roundedDurations)
  await encode(tools.ffmpeg, [
    ...concatInput(list), '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy',
    ...(anyAudio ? aac : []), '-video_track_timescale', timescale, ...commonOutput(), ...mp4, mediaPath(output),
  ], signal, total, fraction => show({ stage: 'encode', fraction: 0.89 + 0.08 * fraction, detail: 'Joining the encoded clips' }))
}

function cutSegments(request: Extract<ExportRequest, { kind: 'cut' }>, source: Source): Segment[] {
  const duration = source.clip.duration
  const { start, end, quality, action } = request
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > duration || end <= start
    || !['fast', 'precise'].includes(quality) || !['keep', 'remove'].includes(action)) {
    throw new Error('Choose a start and end within the video.')
  }
  if (end - start < Math.min(duration, 0.005)) throw new Error('Select at least 5 milliseconds.')
  if (action === 'keep') return [{ source, start, duration: end - start }]
  const segments: Segment[] = []
  if (start > 0) segments.push({ source, start: 0, duration: start })
  if (end < duration) segments.push({ source, start: end, duration: duration - end })
  if (!segments.length) throw new Error('Leave at least one part of the video to export.')
  return segments
}

export async function exportVideo(
  tools: Tools, request: ExportRequest, sources: Source[], selected: string, signal: AbortSignal, show: Notify,
  beginPublish: () => void,
): Promise<ExportResult> {
  let part: string | undefined
  let workspace: string | undefined
  let isFat: boolean | undefined

  try {
    const segments = request.kind === 'cut'
      ? cutSegments(request, sources[0])
      : sources.map(source => ({ source, start: 0, duration: source.clip.duration }))
    const duration = segments.reduce((sum, segment) => sum + segment.duration, 0)
    const fast = request.kind === 'merge'
      ? modeForMerge(sources) === 'fast'
      : request.action === 'keep' && request.quality === 'fast' && sources[0].clip.canFastCut
    const estimate = fast && request.kind === 'merge'
      ? sources.reduce((sum, source) => sum + source.clip.size, 0)
      : undefined
    show({ stage: 'prepare', fraction: 0, detail: 'Checking the export destination' })
    const output = await prepareDestination(selected, sources, estimate)
    isFat = output.isFat
    if (signal.aborted) throw new Cancelled()
    part = path.join(output.folder, `.cutline-${randomUUID()}.part`)
    const reservation = await open(part, 'wx', 0o600)
    await reservation.close()

    async function verify(strictDuration: boolean) {
      const report = await inspect(tools.ffprobe, part!, signal, true)
      const actual = Number(report.format.duration)
      const tolerance = Math.max(0.23, segments.length * 0.04, 1 / (segments[0].source.clip.fps || 30))
      if (!report.streams.some(stream => stream.codec_type === 'video') || !Number.isFinite(actual)
        || actual <= 0 || (strictDuration && Math.abs(actual - duration) > tolerance)) {
        throw new Error('The exported video did not pass the duration check. Try a different cut range or quality setting.')
      }
    }

    if (fast && request.kind === 'cut') {
      const segment = segments[0]
      const { source } = segment
      const progress = (fraction: number) => show({ stage: 'copy', fraction: 0.03 + 0.94 * fraction, detail: 'Copying video frames' })
      progress(0)
      const start = await nearbyKeyframe(tools.ffprobe, source, segment.start, segment.start + duration, signal)
        .catch(error => {
          if (signal.aborted) throw error
          return segment.start
        })
      const snapped = { source, start, duration: segment.start + duration - start }
      await encode(tools.ffmpeg, [
        ...videoInput(snapped), '-t', time(snapped.duration), '-map', `0:${source.video.index}`,
        ...(source.audio ? ['-map', `0:${source.audio.index}`] : []),
        '-c', 'copy', ...commonOutput(), ...mp4, mediaPath(part),
      ], signal, duration, progress)
      await verify(false)
    } else if (request.kind === 'cut' && segments.length === 1) {
      const progress = (fraction: number) => show({ stage: 'encode', fraction: 0.03 + 0.94 * fraction, detail: 'Encoding the cut' })
      progress(0)
      await encodeSingle(tools, segments[0], part, signal, progress)
      await verify(true)
    } else {
      workspace = await mkdtemp(path.join(os.tmpdir(), 'cutline-export-'))
      const progress = (fraction: number) => show({ stage: 'copy', fraction: 0.03 + 0.94 * fraction, detail: 'Joining matching clips' })
      if (fast) {
        try {
          progress(0)
          const list = await concatList(workspace, sources.map(source => source.file))
          // The MP4 muxer corrects minor AAC timestamp overlaps at clip boundaries.
          await encode(tools.ffmpeg, [
            ...concatInput(list, true), '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
            ...commonOutput(), ...mp4, mediaPath(part),
          ], signal, duration, progress, true)
          await verify(true)
        } catch (error) {
          if (signal.aborted || /space|permission|I\/O error|file too large|read-only/i.test(String(error))) throw error
          show({ stage: 'encode', fraction: 0.03, detail: 'The clips need re-encoding' })
          await encodeJoin(tools, segments, workspace, part, signal, show, false)
          await verify(true)
        }
      } else {
        await encodeJoin(tools, segments, workspace, part, signal, show, request.kind === 'cut')
        await verify(true)
      }
    }
    if (signal.aborted) throw new Cancelled()
    beginPublish()
    show({ stage: 'finish', fraction: 0.99, detail: 'Saving the MP4 file' })
    await publishOutput(part, output)
    return { status: 'saved', path: output.file, name: path.basename(output.file), removable: output.removable }
  } catch (error) {
    if (signal.aborted || error instanceof Cancelled) return { status: 'cancelled' }
    throw exportError(error, isFat)
  } finally {
    if (part) await unlink(part).catch(() => {})
    if (workspace) await rm(workspace, { recursive: true, force: true }).catch(() => {})
  }
}

export async function makePreview(tools: Tools, source: Source, output: string, signal: AbortSignal) {
  const [width, height] = dimensions(source, 960)
  const segment = { source, start: 0, duration: source.clip.duration }
  await encode(tools.ffmpeg, [
    '-filter_threads', '2', ...videoInput(segment), '-t', time(segment.duration),
    '-map', `0:${source.video.index}`,
    ...(source.audio ? ['-map', `0:${source.audio.index}`, ...aac, '-ac', '2'] : ['-an']),
    '-vf', videoFilter(source, width, height), '-fps_mode', 'vfr',
    ...h264, '-preset', 'ultrafast', '-crf', '26', ...commonOutput(), ...mp4, mediaPath(output),
  ], signal, segment.duration, () => {})
}
