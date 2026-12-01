import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { DesktopAPI, ExportProgress } from '../src/contracts'

const api: DesktopAPI = {
  openVideos: multiple => ipcRenderer.invoke('clips:open', multiple),
  importDropped: files => ipcRenderer.invoke('clips:drop', files.map(file => webUtils.getPathForFile(file)).filter(Boolean)),
  releaseClips: ids => ipcRenderer.invoke('clips:release', ids),
  preparePreview: id => ipcRenderer.invoke('clips:preview', id),
  stopPreview: id => ipcRenderer.invoke('clips:stop-preview', id),
  mergeMode: ids => ipcRenderer.invoke('clips:merge-mode', ids),
  exportVideo: request => ipcRenderer.invoke('export:start', request),
  cancelExport: () => ipcRenderer.invoke('export:cancel'),
  showExport: file => ipcRenderer.invoke('export:show', file),
  onProgress(callback) {
    const listener = (_event: Electron.IpcRendererEvent, progress: ExportProgress) => callback(progress)
    ipcRenderer.on('export:progress', listener)
    return () => ipcRenderer.removeListener('export:progress', listener)
  },
}

contextBridge.exposeInMainWorld('cutline', api)
