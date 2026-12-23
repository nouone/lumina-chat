import { type Dispatch, type SetStateAction, useEffect, useState } from 'react'

/**
 * A finished reply folds its working steps (searches, page reads, narration) behind one
 * "Worked for …" row, in every mode, so the answer stands apart from the work.
 */
export function useProcessTimelineCollapse(
  generating: boolean | undefined
): [boolean, Dispatch<SetStateAction<boolean>>] {
  const [collapsed, setCollapsed] = useState(true)

  // The summary is hidden during generation. Reset it at the start of each run
  // so it first appears collapsed when the reply completes.
  useEffect(() => {
    if (generating) setCollapsed(true)
  }, [generating])

  return [collapsed, setCollapsed]
}
