export function toolPolicyMessage(reason: string): string {
  return `Blocked by Lumina policy (${reason.replace(/[.!]$/, '')}). Do not attempt this through other tools.`
}

export class ToolPolicyError extends Error {
  constructor(reason: string) {
    super(toolPolicyMessage(reason))
    this.name = 'ToolPolicyError'
  }
}

export type ToolActionClass = 'read' | 'reversible-write' | 'irreversible-external' | 'unverifiable'
export type ToolAdmissionOutcome = 'allowed' | 'denied' | 'approval-required' | 'approved' | 'approval-denied'

export interface ToolAdmissionDecision {
  tool: string
  toolCallId: string
  actionClass: ToolActionClass
  outcome: ToolAdmissionOutcome
  reason?: string
  taints?: boolean
}
