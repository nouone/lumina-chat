export const RUN_FILE_CHANGES_CHANNEL = 'run:file-changes'
export const RUN_REWIND_CHANNEL = 'run:rewind'

export interface RunFileChange {
  path: string
  kind: 'edited' | 'created'
}

export interface RunRewindResult {
  restored: string[]
  conflicts: string[]
  unavailable: string[]
}