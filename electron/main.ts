import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, shell, type BrowserWindow as Window } from 'electron'
import { mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { extensions, modeForMerge, probeSource, type Source } from './probe'
import { exportVideo, makePreview } from './edit'
import { mediaTools } from './process'
import { registerMediaProtocol } from './media-protocol'
import { maxMergeClips, type ExportRequest, type ExportResult, type ImportResult } from '../src/contracts'

protocol.registerSchemesAsPrivileged([{
  scheme: 'cutline-media',
  privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true },
}])

const index = path.join(__dirname, 'ui', 'index.html')
const indexUrl = pathToFileURL(index).href
const tools = mediaTools(app.isPackaged)
const lifetime = new AbortController()
type Entry = {
  source: Source
  preview?: string
  pending?: { controller: AbortController; task: Promise<string> }
}

const clips = new Map<string, Entry>()
const exports = new Set<string>()
const pendingPreviews = new Set<Promise<string>>()
let window: Window | null = null
let previewDirectory: Promise<string> | undefined
let active: { controller: AbortController; task: Promise<ExportResult>; publishing: boolean } | undefined
let importing = false
let quitting = false
let quittingWork = false
let closingWindow = false

function ipc<T extends unknown[], R>(channel: string, listener: (...args: T) => R) {
  ipcMain.handle(channel, (event, ...args) => {
    if (event.sender !== window?.webContents || event.senderFrame?.url !== indexUrl
      || event.senderFrame?.parent) throw new Error('Invalid application window.')
    return listener(...args as T)
  })
}

async function importFiles(files: string[]): Promise<ImportResult> {
  const result: ImportResult = { clips: [], errors: [] }
  const owner = window
  const capacity = Math.max(0, maxMergeClips + 2 - clips.size)
  if (files.length > capacity) result.errors.push({ name: '', message: `Open up to ${maxMergeClips} clips at once.` })
  for (const file of files.slice(0, capacity)) {
    if (lifetime.signal.aborted || !owner || window !== owner) break
    try {
      if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Choose a local video file.')
      const source = await probeSource(tools.ffprobe, file, lifetime.signal)
      if (window !== owner || closingWindow || quittingWork) break
      clips.set(source.clip.id, { source })
      result.clips.push(source.clip)
    } catch (error) {
      const message = error instanceof Error && /no video track|readable video file|operation timed out/i.test(error.message)
        ? error.message
        : 'This file could not be opened as a video. Check its format or try a different copy.'
      result.errors.push({ name: typeof file === 'string' ? path.basename(file) : '', message })
    }
  }
  return result
}

async function withImport(operation: () => Promise<ImportResult>) {
  if (importing) throw new Error('Video files are already being opened.')
  importing = true
  try {
    return await operation()
  } finally {
    importing = false
  }
}

function requireClip(id: string) {
  const entry = clips.get(id)
  if (!entry) throw new Error('One of the selected videos is unavailable. Open it again.')
  return entry
}

function sourcesFor(ids: string[]) {
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > maxMergeClips) throw new Error('Add at least two clips to merge.')
  return ids.map(id => requireClip(id).source)
}

function releaseClips(ids: string[]) {
  if (!Array.isArray(ids)) return
  for (const id of ids) {
    const entry = clips.get(id)
    clips.delete(id)
    entry?.pending?.controller.abort()
    if (entry?.preview) void unlink(entry.preview).catch(() => {})
  }
}

function preparePreview(id: string): Promise<string> {
  const entry = requireClip(id)
  const url = `cutline-media://asset/${id}/preview`
  if (entry.preview) return Promise.resolve(url)
  if (entry.pending) {
    return entry.pending.controller.signal.aborted
      ? entry.pending.task.catch(() => {}).then(() => preparePreview(id))
      : entry.pending.task
  }
  previewDirectory ??= mkdtemp(path.join(os.tmpdir(), 'cutline-preview-'))
  const controller = new AbortController()
  let file: string | undefined
  const task = previewDirectory.then(async directory => {
    file = path.join(directory, `${id}.mp4`)
    await makePreview(tools, entry.source, file, controller.signal)
    if (controller.signal.aborted) throw new Error('Preview cancelled.')
    entry.preview = file
    return url
  }).catch(async () => {
    if (file) await unlink(file).catch(() => {})
    throw new Error('A preview could not be prepared. You can still export this video.')
  }).finally(() => {
    entry.pending = undefined
    pendingPreviews.delete(task)
  })
  entry.pending = { controller, task }
  pendingPreviews.add(task)
  return task
}

const settings = () => path.join(app.getPath('userData'), 'export-folder.json')
async function lastFolder() {
  try {
    const folder = JSON.parse(await readFile(settings(), 'utf8'))
    if (typeof folder === 'string' && path.isAbsolute(folder) && (await stat(folder)).isDirectory()) return folder
  } catch {
    // Fall back to Desktop if the previous drive is unavailable.
  }
  return app.getPath('desktop')
}

async function rememberFolder(file: string) {
  const temporary = `${settings()}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(path.dirname(file)), { mode: 0o600 })
    await rename(temporary, settings())
  } catch {
    await unlink(temporary).catch(() => {})
  }
}

function startExport(request: ExportRequest) {
  if (active) throw new Error('An export is already running.')
  if (!request || !['cut', 'merge'].includes(request.kind)) throw new Error('Choose a Cut or Merge operation.')
  const sources = request.kind === 'cut' ? [requireClip(request.id).source] : sourcesFor(request.ids)
  const owner = window!
  const controller = new AbortController()
  const task = (async (): Promise<ExportResult> => {
    const folder = await lastFolder()
    if (controller.signal.aborted || owner.isDestroyed()) return { status: 'cancelled' }
    const stem = path.parse(sources[0].clip.name).name.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').slice(0, 110)
    const name = request.kind === 'cut' ? `${stem || 'video'}-cut.mp4` : 'merged-video.mp4'
    const selected = await dialog.showSaveDialog(owner, {
      title: 'Export MP4', defaultPath: path.join(folder, name), buttonLabel: 'Save MP4',
      filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    })
    if (selected.canceled || !selected.filePath || controller.signal.aborted) return { status: 'cancelled' }
    const file = selected.filePath.toLowerCase().endsWith('.mp4') ? selected.filePath : `${selected.filePath}.mp4`
    if (file !== selected.filePath && await stat(file).catch(() => undefined)) {
      throw new Error('That MP4 filename already exists. Select the MP4 file directly to confirm replacement.')
    }
    const result = await exportVideo(tools, request, sources, file, controller.signal, progress => {
      if (!owner.isDestroyed()) owner.webContents.send('export:progress', progress)
    }, () => { if (active) active.publishing = true })
    if (result.status === 'saved') {
      exports.add(result.path)
      await rememberFolder(result.path)
    }
    return result
  })().finally(() => { active = undefined })
  active = { controller, task, publishing: false }
  return task
}

function installHandlers() {
  ipc('clips:open', (multiple: boolean) => withImport(async () => {
    const result = await dialog.showOpenDialog(window!, {
      title: multiple ? 'Open videos to merge' : 'Open a video to cut',
      properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
      filters: [{ name: 'Video files', extensions }, { name: 'All files', extensions: ['*'] }],
    })
    return importFiles(result.filePaths)
  }))
  ipc('clips:drop', (files: string[]) => withImport(() => importFiles(Array.isArray(files) ? files : [])))
  ipc('clips:release', releaseClips)
  ipc('clips:preview', preparePreview)
  ipc('clips:stop-preview', (id: string) => { clips.get(id)?.pending?.controller.abort() })
  ipc('clips:merge-mode', (ids: string[]) => modeForMerge(sourcesFor(ids)))
  ipc('export:start', startExport)
  ipc('export:cancel', () => { if (!active?.publishing) active?.controller.abort() })
  ipc('export:show', (file: string) => {
    if (!exports.has(file)) throw new Error('That export is unavailable.')
    shell.showItemInFolder(file)
  })
}

function createWindow() {
  closingWindow = false
  const next = new BrowserWindow({
    width: 1200, height: 820, minWidth: 760, minHeight: 650,
    backgroundColor: '#101116', show: false, title: 'Cutline',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 17, y: 20 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, spellcheck: false,
    },
  })
  window = next
  next.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  next.webContents.on('will-navigate', event => {
    if (event.url !== indexUrl || active || importing) event.preventDefault()
    else releaseClips([...clips.keys()])
  })
  next.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  next.webContents.session.setPermissionCheckHandler(() => false)
  next.once('ready-to-show', () => next.show())
  next.on('close', event => {
    if (!active || quitting) return
    event.preventDefault()
    if (closingWindow) return
    closingWindow = true
    if (!active.publishing) active.controller.abort()
    void active.task.catch(() => {}).finally(() => { if (!next.isDestroyed()) next.close() })
  })
  next.on('closed', () => {
    releaseClips([...clips.keys()])
    window = null
  })
  void next.loadFile(index).catch(error => {
    dialog.showErrorBox('Cutline could not start', error.message)
    app.quit()
  })
}

app.setName('Cutline')
app.setAppUserModelId('app.cutline.desktop')
app.whenReady().then(() => {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ]))
  installHandlers()
  registerMediaProtocol(id => clips.get(id))
  createWindow()
  app.on('activate', () => { if (!window && !quittingWork) createWindow() })
})
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('before-quit', event => {
  if (quitting) return
  event.preventDefault()
  if (quittingWork) return
  quittingWork = true
  lifetime.abort()
  if (!active?.publishing) active?.controller.abort()
  releaseClips([...clips.keys()])
  void Promise.allSettled([...pendingPreviews, active?.task]).then(async () => {
    if (previewDirectory) {
      const directory = await previewDirectory.catch(() => undefined)
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
    }
    quitting = true
    app.quit()
  })
})
