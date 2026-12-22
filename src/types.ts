export const profilePattern = /^[a-zA-Z0-9_-]{1,64}$/
export type ProfileMap = Record<string, string>
export interface BrowserProfile {
  name: string
  profileId?: string
  label?: string
  cdpContextId?: string
  connected?: boolean
}

export const navigationWaits = ['commit', 'domcontentloaded', 'load'] as const

export interface TabLease {
  tabId: string
  agentId: string
  expiresAt: number
}

export interface TabInfo {
  tabId: string
  profile?: string
  url: string
  title: string
}

export interface AxNodeSummary {
  backendNodeId: number
  role: string
  name: string
  frameId: string
  frameHint?: string
  landmark: string
  value?: string
  checked?: boolean | 'mixed'
  pressed?: boolean | 'mixed'
  expanded?: boolean
  selected?: boolean
  focused?: boolean
  inLayer?: boolean
  disabled?: boolean
}

export interface SignedRef extends AxNodeSummary {
  ref: string
  tabId: string
  epoch: number
}

export interface AxSnapshot {
  tabId: string
  epoch: number
  url: string
  nodes: SignedRef[]
  /** Local, non-enumerable index. Never send the unbudgeted view. */
  full?: ReadonlyMap<string, SignedRef>
  hidden?: number
  interactive?: number
  hasCanvas?: boolean
  canvasId?: number
  documentId?: string
  hasCanvasOrEmptyInteractive?: boolean
  text: string
}

export interface AxDiff {
  added: SignedRef[]
  changed: SignedRef[]
  removed: string[]
  text: string
}

export type ActionEffect = 'changed' | 'unchanged' | 'unknown'

export interface EpochEvent {
  tabId: string
  epoch: number
  reason: 'framenavigated' | 'checkpoint'
}
