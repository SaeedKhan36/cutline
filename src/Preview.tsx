import { Film, LoaderCircle, Maximize, Pause, Play, Volume2, VolumeX } from 'lucide-react'
import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import type { Clip } from './contracts'
import { clock } from './time'

interface Props {
  clip: Clip
  player: RefObject<HTMLVideoElement | null>
  onTime: (value: number) => void
  range?: { start: number; end: number }
}

export function Preview({ clip, player, onTime, range }: Props) {
  const [url, setUrl] = useState(clip.previewUrl)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  const [current, setCurrent] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const screen = useRef<HTMLDivElement>(null)
  const tried = useRef(false)

  useEffect(() => () => {
    if (tried.current) void window.cutline.stopPreview(clip.id).catch(() => {})
  }, [clip.id])

  function seek(value: number) {
    const video = player.current
    if (video && Number.isFinite(video.duration)) video.currentTime = Math.min(value, video.duration)
  }

  async function play() {
    const video = player.current
    if (!video || !loaded) return
    if (!video.paused) {
      video.pause()
    } else {
      if (range && (video.currentTime < range.start || video.currentTime >= range.end - 0.02)) seek(range.start)
      await video.play().catch(() => {})
    }
  }

  async function fallback() {
    if (tried.current) { setFailed(true); return }
    tried.current = true
    setLoaded(false)
    setPending(true)
    try {
      setUrl(await window.cutline.preparePreview(clip.id))
    } catch {
      setFailed(true)
    } finally {
      setPending(false)
    }
  }

  const percent = Math.min(100, current / clip.duration * 100)
  const style = { '--played': `${percent}%` } as CSSProperties
  return <div className="player">
    <div className="player-screen" ref={screen}>
      <video
        ref={player} src={url} playsInline preload="metadata" muted={muted}
        aria-label={`Preview of ${clip.name}`}
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
        onLoadedMetadata={() => setLoaded(true)}
        onError={() => void fallback()}
        onTimeUpdate={() => {
          const video = player.current
          if (!video) return
          if (range && !video.paused && video.currentTime >= range.end) {
            video.pause()
            seek(range.end)
          }
          const position = Math.min(clip.duration, video.currentTime)
          setCurrent(position)
          onTime(position)
        }}
      />
      {loaded && <button type="button" className="screen-toggle" aria-label={playing ? 'Pause video' : 'Play video'} onClick={() => void play()} tabIndex={-1} />}
      {!loaded && <div className="screen-message" role="status">
        {pending || !failed ? <LoaderCircle className="spin" size={25} /> : <Film size={27} />}
        <span>{pending ? 'Preparing a compatible preview…' : failed ? 'Preview unavailable. You can still export.' : 'Loading preview…'}</span>
      </div>}
    </div>
    <div className="transport">
      <button type="button" className="icon-button play-button" disabled={!loaded} aria-label={playing ? 'Pause' : 'Play'} onClick={() => void play()}>
        {playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
      </button>
      <span className="timecode">{clock(current, true)}</span>
      <input type="range" className="scrubber" aria-label="Playback position" min={0} max={clip.duration} step="any"
        value={current} style={style} disabled={!loaded} onChange={event => seek(Number(event.currentTarget.value))} />
      <span className="timecode muted duration">{clock(clip.duration, true)}</span>
      <button type="button" className="icon-button" aria-label={muted ? 'Unmute' : 'Mute'} disabled={!loaded || !clip.hasAudio}
        onClick={() => setMuted(value => !value)}>{muted ? <VolumeX size={17} /> : <Volume2 size={17} />}</button>
      <button type="button" className="icon-button" aria-label="Fullscreen preview" disabled={!loaded}
        onClick={() => void screen.current?.requestFullscreen().catch(() => {})}><Maximize size={16} /></button>
    </div>
  </div>
}
