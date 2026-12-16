import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ToolCallRunningDots } from '../message-parts/timeline-primitives'

export default function ReplyWaiting() {
  const { t } = useTranslation()
  const [startedAt] = useState(Date.now)
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [startedAt])

  return (
    <div role="status" aria-label={t('Preparing response.') || undefined} className="inline-flex items-center gap-2 py-2 text-xs text-chatbox-secondary">
      <ToolCallRunningDots />
      {elapsed >= 5 && <span aria-hidden="true" className="text-xs tabular-nums">{elapsed}s</span>}
    </div>
  )
}

// Work mode: shown while the reply waits on the model again after a finished tool call
// (or before any part exists). The caller keys this on the part it is waiting after, so
// a new part or status unmounts it and the count restarts from the new moment.
export function WaitingForModel() {
  const { t } = useTranslation()
  const [startedAt] = useState(Date.now)
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [startedAt])

  return (
    <div role="status" className="py-2 text-xs text-chatbox-secondary tabular-nums">
      {t('Waiting for model… {{seconds}}s', { seconds: elapsed })}
    </div>
  )
}
