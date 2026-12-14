import { RUN_FILE_CHANGES_CHANNEL, RUN_REWIND_CHANNEL, type RunFileChange, type RunRewindResult } from '@shared/run-checkpoints'

export const runCheckpoints = {
  list: (runId: string): Promise<RunFileChange[]> => window.electronAPI.invoke(RUN_FILE_CHANGES_CHANNEL, runId),
  rewind: (runId: string): Promise<RunRewindResult> => window.electronAPI.invoke(RUN_REWIND_CHANNEL, runId),
}