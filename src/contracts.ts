export const maxMergeClips = 150

export type CutQuality = 'fast' | 'precise'
export type CutAction = 'keep' | 'remove'

export interface Clip {
  id: string
  name: string
  duration: number
  width: number
  height: number
  fps: number
  size: number
  videoCodec: string
  hasAudio: boolean
  canFastCut: boolean
  previewUrl: string
}

export interface ImportResult {
  clips: Clip[]
  errors: { name: string; message: string }[]
}

export type ExportRequest =
  | { kind: 'cut'; id: string; start: number; end: number; action: CutAction; quality: CutQuality }
  | { kind: 'merge'; ids: string[] }

export interface ExportProgress {
  stage: 'prepare' | 'copy' | 'encode' | 'finish'
  fraction: number
  detail: string
}

export type ExportResult =
  | { status: 'cancelled' }
  | { status: 'saved'; name: string; path: string; removable: boolean }

export interface DesktopAPI {
  openVideos(multiple: boolean): Promise<ImportResult>
  importDropped(files: File[]): Promise<ImportResult>
  releaseClips(ids: string[]): Promise<void>
  preparePreview(id: string): Promise<string>
  stopPreview(id: string): Promise<void>
  mergeMode(ids: string[]): Promise<'fast' | 'precise'>
  exportVideo(request: ExportRequest): Promise<ExportResult>
  cancelExport(): Promise<void>
  showExport(path: string): Promise<void>
  onProgress(listener: (progress: ExportProgress) => void): () => void
}
