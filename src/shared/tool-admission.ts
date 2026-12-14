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
