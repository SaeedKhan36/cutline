import {
  AlertCircle, ArrowDown, ArrowUp, Check, ChevronRight, Download, Film, FolderOpen, GripVertical,
  Layers2, LoaderCircle, Plus, Scissors, Upload, X,
} from 'lucide-react'
import { useEffect, useRef, useState, type CSSProperties, type DragEvent } from 'react'
import { maxMergeClips, type Clip, type CutAction, type CutQuality, type ExportProgress, type ExportRequest, type ExportResult, type ImportResult } from './contracts'
import { Preview } from './Preview'
import { clock, describeError, fileSize } from './time'

type Mode = 'cut' | 'merge'
type Notice = { text: string; kind: 'info' | 'error' }
type Saved = Extract<ExportResult, { status: 'saved' }>
const preparing: ExportProgress = { stage: 'prepare', fraction: 0, detail: 'Choose where to save the MP4' }

function ClipDetails({ clip }: { clip: Clip }) {
  return <span className="clip-details">
    <span>{clip.width} × {clip.height}</span>
    <span>{clip.fps ? `${Number(clip.fps.toFixed(2))} fps` : clip.videoCodec.toUpperCase()}</span>
    <span>{fileSize(clip.size)}</span>
  </span>
}

function TimeField({ label, value, max, onChange, onMark }: {
  label: string; value: number; max: number; onChange: (value: number) => void; onMark: () => void
}) {
  const [draft, setDraft] = useState<string>()
  function commit() {
    if (draft !== undefined && draft.trim() !== '' && Number.isFinite(Number(draft))) onChange(Number(draft))
    setDraft(undefined)
  }
  return <div className="time-field">
    <label>
      <span>{label}</span>
      <div className="seconds-field">
        <input aria-label={`${label} time in seconds`} type="number" min={0} max={max} step="any"
          value={draft ?? Number(value.toFixed(3))} onChange={event => setDraft(event.currentTarget.value)} onBlur={commit}
          onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} />
        <span>s</span>
      </div>
    </label>
    <button className="text-button mark-button" type="button" onClick={onMark}>Use playhead</button>
  </div>
}

function Empty({ mode, add, importing }: { mode: Mode; add: () => void; importing: boolean }) {
  const cut = mode === 'cut'
  return <section className="empty-panel" aria-label={cut ? 'Open a video' : 'Add videos to merge'}>
    <div className="empty-content">
      <div className="upload-symbol">{importing ? <LoaderCircle size={30} className="spin" /> : <Upload size={30} strokeWidth={1.6} />}</div>
      <h2>{cut ? 'Drop a video here' : 'Drop videos here'}</h2>
      <p>{cut ? 'Open a video to select the part you want to keep or remove.' : 'Add two or more clips and arrange them in playback order.'}</p>
      <button className="button primary" type="button" disabled={importing} onClick={add}>
        <FolderOpen size={17} />{importing ? 'Opening…' : cut ? 'Open video' : 'Add videos'}
      </button>
      <span className="formats">MP4, MOV, MKV, WebM and more</span>
    </div>
  </section>
}

export function App() {
  const [mode, setMode] = useState<Mode>('cut')
  const [cut, setCut] = useState<Clip>()
  const [start, setStart] = useState(0)
  const [end, setEnd] = useState(0)
  const [action, setAction] = useState<CutAction>('keep')
  const [quality, setQuality] = useState<CutQuality>('fast')
  const [queue, setQueue] = useState<Clip[]>([])
  const [selected, setSelected] = useState<string>()
  const [mergeMode, setMergeMode] = useState<'fast' | 'precise'>()
  const [importing, setImporting] = useState(false)
  const [dragFiles, setDragFiles] = useState(false)
  const [dragClip, setDragClip] = useState<string>()
  const [dragOver, setDragOver] = useState<string>()
  const [notice, setNotice] = useState<Notice>()
  const [saved, setSaved] = useState<Saved>()
  const [progress, setProgress] = useState<ExportProgress>()
  const [cancelling, setCancelling] = useState(false)
  const [playhead, setPlayhead] = useState(0)
  const [previewCut, setPreviewCut] = useState(false)
  const player = useRef<HTMLVideoElement>(null)
  const cutTab = useRef<HTMLButtonElement>(null)
  const mergeTab = useRef<HTMLButtonElement>(null)
  const busy = importing || Boolean(progress)
  const removableHint = saved?.removable ? ' Eject the drive before unplugging it.' : ''
  const chosen = mode === 'cut' ? cut : queue.find(clip => clip.id === selected) ?? queue[0]
  const total = mode === 'cut'
    ? action === 'keep' ? end - start : (cut?.duration ?? 0) - (end - start)
    : queue.reduce((sum, clip) => sum + clip.duration, 0)
  const valid = mode === 'cut' ? Boolean(cut && end > start && total > 0.000001) : queue.length >= 2

  useEffect(() => window.cutline.onProgress(setProgress), [])
  useEffect(() => {
    let current = true
    setMergeMode(undefined)
    if (queue.length >= 2) {
      void window.cutline.mergeMode(queue.map(clip => clip.id)).then(value => {
        if (current) setMergeMode(value)
      }).catch(() => {})
    }
    return () => { current = false }
  }, [queue])

  function switchMode(next: Mode) {
    if (busy || next === mode) return
    setMode(next)
    setPlayhead(0)
    setPreviewCut(false)
    setNotice(undefined)
    setSaved(undefined)
  }

  async function importVideos(operation: () => Promise<ImportResult>) {
    if (busy) return
    setImporting(true)
    setSaved(undefined)
    setNotice(undefined)
    try {
      const result = await operation()
      const { clips, errors } = result
      if (errors.length) {
        const first = errors[0]
        const extra = errors.length - 1
        setNotice({
          kind: 'error',
          text: `${first.name ? `${first.name}. ` : ''}${first.message}${extra ? ` ${extra} more could not be opened.` : ''}`,
        })
      }
      if (!clips.length) return
      if (mode === 'cut') {
        const next = clips[0]
        const release = [...clips.slice(1).map(clip => clip.id), ...(cut ? [cut.id] : [])]
        if (release.length) await window.cutline.releaseClips(release)
        setCut(next)
        setStart(0)
        setEnd(next.duration)
        setAction('keep')
        setQuality(next.canFastCut ? 'fast' : 'precise')
        setPreviewCut(false)
        setPlayhead(0)
        if (clips.length > 1 && !errors.length) setNotice({ kind: 'info', text: 'Cut opened the first video. Use Merge to open several clips.' })
      } else {
        const available = maxMergeClips - queue.length
        const accepted = clips.slice(0, available)
        if (accepted.length < clips.length) {
          void window.cutline.releaseClips(clips.slice(available).map(clip => clip.id)).catch(() => {})
          setNotice({ kind: 'info', text: `Merge supports up to ${maxMergeClips} clips at once.` })
        }
        setQueue(list => [...list, ...accepted])
        setSelected(id => id ?? accepted[0]?.id)
      }
    } catch (error) {
      setNotice({ kind: 'error', text: describeError(error) })
    } finally {
      setImporting(false)
    }
  }

  const open = () => void importVideos(() => window.cutline.openVideos(mode === 'merge'))
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'o') {
        event.preventDefault()
        open()
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  })

  function updateStart(value: number) {
    setPreviewCut(false)
    setSaved(undefined)
    setStart(Math.max(0, Math.min(end, value)))
  }

  function updateEnd(value: number) {
    setPreviewCut(false)
    setSaved(undefined)
    setEnd(Math.max(start, Math.min(cut?.duration ?? 0, value)))
  }

  function moveItem(id: string, position: number) {
    setSaved(undefined)
    setQueue(list => {
      const from = list.findIndex(clip => clip.id === id)
      if (from < 0 || from === position || position < 0 || position >= list.length) return list
      const next = list.slice()
      next.splice(position, 0, next.splice(from, 1)[0])
      return next
    })
  }

  function removeItem(id: string) {
    setSaved(undefined)
    const index = queue.findIndex(clip => clip.id === id)
    const next = queue.filter(clip => clip.id !== id)
    setQueue(next)
    if (selected === id) setSelected(next[Math.min(index, next.length - 1)]?.id)
    void window.cutline.releaseClips([id]).catch(() => {})
  }

  function drop(event: DragEvent) {
    event.preventDefault()
    setDragFiles(false)
    if (event.dataTransfer.files.length) {
      const files = Array.from(event.dataTransfer.files)
      void importVideos(() => window.cutline.importDropped(mode === 'cut' ? files.slice(0, 1) : files))
    }
  }

  async function beginExport() {
    if (!valid || busy) return
    const request: ExportRequest = mode === 'cut' && cut
      ? { kind: 'cut', id: cut.id, start, end, action, quality }
      : { kind: 'merge', ids: queue.map(clip => clip.id) }
    player.current?.pause()
    setNotice(undefined)
    setSaved(undefined)
    setProgress(preparing)
    try {
      const result = await window.cutline.exportVideo(request)
      if (result.status === 'saved') setSaved(result)
      else if (cancellingRef.current) setNotice({ kind: 'info', text: 'Export cancelled.' })
    } catch (error) {
      setNotice({ kind: 'error', text: describeError(error) })
    } finally {
      setProgress(undefined)
      setCancelling(false)
      cancellingRef.current = false
    }
  }

  const cancellingRef = useRef(false)
  async function cancel() {
    cancellingRef.current = true
    setCancelling(true)
    try {
      await window.cutline.cancelExport()
    } catch (error) {
      setNotice({ kind: 'error', text: describeError(error) })
      setCancelling(false)
    }
  }

  const selection = cut ? {
    '--trim-in': `${start / cut.duration * 100}%`,
    '--trim-out': `${end / cut.duration * 100}%`,
    '--playhead': `${playhead / cut.duration * 100}%`,
  } as CSSProperties : undefined

  return <div className="app" onDragOver={event => {
    event.preventDefault()
    if (event.dataTransfer.types.includes('Files') && !busy) { event.dataTransfer.dropEffect = 'copy'; setDragFiles(true) }
  }} onDragLeave={event => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragFiles(false)
  }} onDrop={drop}>
    <header className={`topbar ${navigator.userAgent.includes('Macintosh') ? 'mac' : ''}`}>
      <div className="brand"><span className="brand-icon"><Scissors size={16} strokeWidth={2.5} /></span>Cutline</div>
      <div className="tabs" role="tablist" aria-label="Editing mode" onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        const next = event.key === 'Home' ? 'cut' : event.key === 'End' ? 'merge' : mode === 'cut' ? 'merge' : 'cut'
        event.preventDefault()
        switchMode(next)
        const tab = next === 'cut' ? cutTab : mergeTab
        tab.current?.focus()
      }}>
        <button ref={cutTab} id="tab-cut" role="tab" aria-selected={mode === 'cut'} aria-controls="editor" tabIndex={mode === 'cut' ? 0 : -1}
          disabled={busy} onClick={() => switchMode('cut')}><Scissors size={16} /> Cut</button>
        <button ref={mergeTab} id="tab-merge" role="tab" aria-selected={mode === 'merge'} aria-controls="editor" tabIndex={mode === 'merge' ? 0 : -1}
          disabled={busy} onClick={() => switchMode('merge')}><Layers2 size={16} /> Merge</button>
      </div>
    </header>

    <main className="workspace" id="editor" role="tabpanel" aria-labelledby={`tab-${mode}`}>
      <div className="workspace-heading">
        <div>
          <h1>{mode === 'cut' ? 'Cut a video' : 'Merge videos'}</h1>
          <p>{mode === 'cut' ? 'Set the start and end points for your cut.' : 'Arrange your clips, then export them as one MP4.'}</p>
        </div>
        {chosen && <button type="button" className="button secondary" onClick={open} disabled={busy}>
          {importing ? <LoaderCircle size={16} className="spin" /> : mode === 'cut' ? <FolderOpen size={16} /> : <Plus size={17} />}
          {importing ? 'Opening…' : mode === 'cut' ? 'Replace video' : 'Add videos'}
        </button>}
      </div>

      {chosen ? <div className="edit-grid">
        <section className="preview-column" aria-label="Video preview">
          <Preview key={chosen.id} clip={chosen} player={player} onTime={setPlayhead} range={mode === 'cut' && previewCut ? { start, end } : undefined} />
          <div className="source-card">
            <span className="file-icon"><Film size={18} /></span>
            <div className="source-text"><strong title={chosen.name}>{chosen.name}</strong><ClipDetails clip={chosen} /></div>
            <span className="timecode muted source-duration">{clock(chosen.duration)}</span>
          </div>
        </section>

        {mode === 'cut' && cut ? <section className="edit-panel" aria-label="Cut settings">
          <div className="panel-heading"><Scissors size={17} /><h2>Cut range</h2></div>
          <fieldset disabled={busy}>
            <legend className="sr-only">Cut action</legend>
            <div className="segmented">
              <button type="button" aria-pressed={action === 'keep'} onClick={() => { setAction('keep'); setPreviewCut(false); setSaved(undefined) }}>Keep range</button>
              <button type="button" aria-pressed={action === 'remove'} onClick={() => { setAction('remove'); setPreviewCut(false); setSaved(undefined) }}>Remove range</button>
            </div>
            <div className="range-editor" style={selection}>
              <div className={`trim-track ${action === 'remove' ? 'removal' : ''}`}><span className="trim-ticks" /><span className="trim-fill" /><span className="playhead" /></div>
              <input type="range" className="trim-slider start-slider" aria-label="Cut start" min={0} max={cut.duration} step="any" value={start}
                onChange={event => updateStart(Number(event.currentTarget.value))} />
              <input type="range" className="trim-slider end-slider" aria-label="Cut end" min={0} max={cut.duration} step="any" value={end}
                onChange={event => updateEnd(Number(event.currentTarget.value))} />
              <div className="range-labels timecode"><span>00:00</span><span>{clock(cut.duration)}</span></div>
            </div>
            <div className="range-fields">
              <TimeField label="Start" value={start} max={end} onChange={updateStart} onMark={() => updateStart(playhead)} />
              <TimeField label="End" value={end} max={cut.duration} onChange={updateEnd} onMark={() => updateEnd(playhead)} />
            </div>
            <button type="button" className="text-button preview-link" disabled={end <= start} onClick={() => {
              const video = player.current
              if (!video || !Number.isFinite(video.duration)) return
              setPreviewCut(true)
              video.currentTime = start
              void video.play().catch(() => {})
            }}>Play selected range <ChevronRight size={15} /></button>
            <div className="panel-divider" />
            <div className="field-heading">Export quality</div>
            <div className="segmented">
              <button type="button" aria-pressed={quality === 'fast' && action === 'keep'} disabled={!cut.canFastCut || action === 'remove'} onClick={() => { setQuality('fast'); setSaved(undefined) }}>Fast</button>
              <button type="button" aria-pressed={quality === 'precise' || action === 'remove'} onClick={() => { setQuality('precise'); setSaved(undefined) }}>Precise</button>
            </div>
            <p className="panel-hint">
              {action === 'remove' ? 'Precise mode joins the parts outside the selected range.'
                : !cut.canFastCut ? 'This format needs re-encoding to export as MP4.'
                : quality === 'fast' ? 'Keeps the original encoding. Cut points can shift to nearby keyframes.'
                : 'Re-encodes the video to cut at the selected frames.'}
            </p>
          </fieldset>
        </section> : <section className="edit-panel merge-panel" aria-label="Merge settings">
          <div className="panel-heading"><Layers2 size={18} /><h2>Clip order</h2><span className="clip-count">{queue.length}</span></div>
          <p className="panel-hint queue-hint">Drag clips to change the playback order.</p>
          <ol className="queue">
            {queue.map((clip, index) => <li key={clip.id} className={`queue-item ${clip.id === chosen.id ? 'selected' : ''} ${dragOver === clip.id ? 'drop-target' : ''}`}
              draggable={!busy} onDragStart={event => {
                event.dataTransfer.setData('application/x-cutline-clip', clip.id)
                event.dataTransfer.effectAllowed = 'move'
                setDragClip(clip.id)
              }} onDragOver={event => {
                if (!dragClip || busy) return
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
                setDragOver(clip.id)
              }} onDragEnd={() => { setDragClip(undefined); setDragOver(undefined) }} onDrop={event => {
                if (!dragClip || busy) return
                event.preventDefault()
                event.stopPropagation()
                moveItem(dragClip, index)
                setDragClip(undefined)
                setDragOver(undefined)
              }}>
              <GripVertical className="grip" size={15} aria-hidden="true" />
              <button type="button" className="clip-select" aria-label={`Preview ${clip.name}`} aria-pressed={clip.id === chosen.id}
                onClick={() => { setSelected(clip.id); setPlayhead(0) }}><span>{clip.name}</span><span className="timecode muted">{clock(clip.duration)}</span></button>
              <button type="button" className="icon-button queue-action" aria-label={`Move ${clip.name} up`} disabled={busy || index === 0}
                onClick={() => moveItem(clip.id, index - 1)}><ArrowUp size={15} /></button>
              <button type="button" className="icon-button queue-action" aria-label={`Move ${clip.name} down`} disabled={busy || index === queue.length - 1}
                onClick={() => moveItem(clip.id, index + 1)}><ArrowDown size={15} /></button>
              <button type="button" className="icon-button queue-action" aria-label={`Remove ${clip.name}`} disabled={busy}
                onClick={() => removeItem(clip.id)}><X size={16} /></button>
            </li>)}
          </ol>
          <div className="merge-info">
            <span className="field-heading">{queue.length < 2 ? 'Add one more clip' : mergeMode === 'fast' ? 'Fast merge' : mergeMode === 'precise' ? 'Re-encoding needed' : 'Checking clip formats…'}</span>
            {queue.length >= 2 && mergeMode && <p className="panel-hint">{mergeMode === 'fast' ? 'The clips match and can be joined without re-encoding.' : 'The clips will be converted to a shared size, frame rate, and audio format.'}</p>}
          </div>
        </section>}
      </div> : <Empty mode={mode} add={open} importing={importing} />}

      {notice && <div className={`notice ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
        <AlertCircle size={17} /><span>{notice.text}</span><button type="button" className="icon-button" aria-label="Dismiss message" onClick={() => setNotice(undefined)}><X size={16} /></button>
      </div>}
      {dragFiles && <div className="drop-overlay"><Upload size={34} /><strong>{mode === 'cut' ? 'Drop to open video' : 'Drop to add videos'}</strong></div>}
    </main>

    <footer className="export-bar">
      {progress ? <>
        <div className="export-status"><div className="progress-label"><span role="status">{cancelling ? 'Cancelling export…' : progress.detail}</span>
          <span className="timecode">{Math.floor(progress.fraction * 100)}%</span></div>
          <progress aria-label="Export progress" max={1} value={progress.fraction} /></div>
        <button type="button" className="button secondary" onClick={() => void cancel()}
          disabled={cancelling || progress.stage === 'finish' || progress.detail === preparing.detail}>Cancel</button>
      </> : saved ? <>
        <div className="export-status saved-status" role="status"><span className="success-icon"><Check size={18} /></span>
          <div><strong title={saved.path}>Saved {saved.name}</strong><p>{removableHint.trim() || saved.path}</p></div></div>
        <button type="button" className="button secondary" onClick={() => void window.cutline.showExport(saved.path).catch(error => setNotice({ kind: 'error', text: describeError(error) }))}>
          <FolderOpen size={17} /> Show in folder</button>
        <button type="button" className="button primary" disabled={!valid || busy} onClick={() => void beginExport()}><Download size={17} /> Export MP4</button>
      </> : <>
        <div className="export-status">
          <div className="export-label">MP4 export</div>
          <p>{valid ? `${clock(total, true)} · Save to Desktop, a folder, or a USB drive`
            : mode === 'cut' ? cut ? 'Select a non-empty cut range' : 'Open a video to export' : 'Add at least two clips to export'}</p>
        </div>
        <button type="button" className="button primary export-button" disabled={!valid || busy} onClick={() => void beginExport()}>
          <Download size={17} /> Export MP4
        </button>
      </>}
    </footer>
  </div>
}
