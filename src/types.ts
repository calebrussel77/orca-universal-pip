export interface PipSettings {
  autoPipOnWorkspaceSwitch: boolean
  autoPipOnTabSwitch: boolean
  onlyWhenPlaying: boolean
  autoExitOnReturn: boolean
  autoExitOnJumpBack: boolean
  redirectOnNativeBackToTab: boolean
  redirectOnPausedNativeExit: boolean
  minVideoWidth: number
  showIdleStatusButton: boolean
  excludedDomains: string[]
}

export const DEFAULT_PIP_SETTINGS: PipSettings = {
  autoPipOnWorkspaceSwitch: true,
  autoPipOnTabSwitch: true,
  onlyWhenPlaying: true,
  autoExitOnReturn: true,
  autoExitOnJumpBack: true,
  redirectOnNativeBackToTab: true,
  redirectOnPausedNativeExit: true,
  minVideoWidth: 200,
  showIdleStatusButton: true,
  excludedDomains: []
}

export interface BrowserTab {
  browserPageId: string
  url: string
  title: string
  active: boolean
  loaded: boolean
  worktreeId: string
}

export interface VideoInspection {
  found: boolean
  isPlaying: boolean
  isPip: boolean
  title: string
  width: number
  height: number
  muted: boolean
}

export interface EnterPipResult {
  ok: boolean
  alreadyActive?: boolean
  width?: number
  height?: number
  error?: string
}

export type PipLeaveReason =
  | 'back_to_tab'
  | 'leave_while_paused'
  | 'close'
  | 'plugin_exit'
  | 'pending'
  | null

export interface PipStatusCheck {
  active: boolean
  paused: boolean | null
  title: string
  leaveReason?: PipLeaveReason
}

export interface ActivePipState {
  browserPageId: string
  workspaceId: string
  workspaceName: string
  worktreeId: string
  title: string
  url: string
  paused: boolean
  startedAt: number
}

export interface WorkspaceDescriptor {
  id: string
  name: string
  path: string
}

export interface OrcaBrowserClient {
  listLoadedTabs(): Promise<BrowserTab[]>
  inspectTab(pageId: string, minWidth: number): Promise<VideoInspection | null>
  enterPip(pageId: string, minWidth: number, onlyPlaying: boolean): Promise<EnterPipResult>
  checkPipActive(pageId: string): Promise<PipStatusCheck | null>
  togglePlayPause(pageId: string): Promise<{ ok: boolean; paused: boolean | null }>
  exitPip(pageId: string): Promise<boolean>
  focusTab(pageId: string): Promise<boolean>
}
