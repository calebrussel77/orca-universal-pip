import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  DEFAULT_PIP_SETTINGS,
  type ActivePipState,
  type BrowserTab,
  type OrcaBrowserClient,
  type PipSettings,
  type VideoInspection,
  type WorkspaceDescriptor
} from './types.ts'

const STORAGE_KEY_ACTIVE_PIP = 'activePip'
const WATCHER_INTERVAL_MS = 800
const TAB_WATCHER_INTERVAL_MS = 1500
const MAX_STATUS_TITLE_LEN = 34

interface TabVideoCandidate {
  tab: BrowserTab
  inspection: VideoInspection
}

export function cleanVideoTitle(rawTitle: string, fallbackUrl: string): string {
  let title = rawTitle.trim()
  // Strip notification counter prefixes like "(318) " on YouTube/X/etc.
  title = title.replace(/^\(\d+\+?\)\s*/, '')
  // Strip common platform suffixes to maximize useful title space in status bar.
  title = title.replace(/\s*[-–|·]\s*(YouTube|Twitch|Vimeo|Loom|Dailymotion)$/i, '').trim()
  if (!title) {
    try {
      title = new URL(fallbackUrl).hostname.replace(/^www\./, '')
    } catch {
      title = 'Vidéo'
    }
  }
  return title
}

export function parseExcludedDomains(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((entry) =>
      entry
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/^www\./, '')
        .replace(/\/.*$/, '')
        .replace(/:\d+$/, '')
        .replace(/^\.+|\.+$/g, '')
    )
    .filter((entry) => entry.length > 0)
}

export function isUrlExcluded(url: string, excludedDomains: readonly string[]): boolean {
  if (excludedDomains.length === 0 || !url) return false
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '')
    return excludedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`))
  } catch {
    return false
  }
}

export function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  return `${text.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function extractPathFromWorktreeId(id: string): string | null {
  const sep = id.indexOf('::')
  if (sep === -1) return null
  return normalizePath(id.slice(sep + 2))
}

export function workspacesMatch(
  workspaceId: string,
  tabWorktreeId: string,
  workspacePath?: string
): boolean {
  if (workspaceId === tabWorktreeId) return true
  const wsPath = workspacePath ? normalizePath(workspacePath) : extractPathFromWorktreeId(workspaceId)
  const tabPath = extractPathFromWorktreeId(tabWorktreeId)
  if (wsPath && tabPath && wsPath === tabPath) return true
  return false
}

function parseSettings(raw: Record<string, JsonValue>): PipSettings {
  return {
    autoPipOnWorkspaceSwitch:
      typeof raw.autoPipOnWorkspaceSwitch === 'boolean'
        ? raw.autoPipOnWorkspaceSwitch
        : DEFAULT_PIP_SETTINGS.autoPipOnWorkspaceSwitch,
    autoPipOnTabSwitch:
      typeof raw.autoPipOnTabSwitch === 'boolean'
        ? raw.autoPipOnTabSwitch
        : DEFAULT_PIP_SETTINGS.autoPipOnTabSwitch,
    onlyWhenPlaying:
      typeof raw.onlyWhenPlaying === 'boolean'
        ? raw.onlyWhenPlaying
        : DEFAULT_PIP_SETTINGS.onlyWhenPlaying,
    autoExitOnReturn:
      typeof raw.autoExitOnReturn === 'boolean'
        ? raw.autoExitOnReturn
        : DEFAULT_PIP_SETTINGS.autoExitOnReturn,
    autoExitOnJumpBack:
      typeof raw.autoExitOnJumpBack === 'boolean'
        ? raw.autoExitOnJumpBack
        : DEFAULT_PIP_SETTINGS.autoExitOnJumpBack,
    redirectOnNativeBackToTab:
      typeof raw.redirectOnNativeBackToTab === 'boolean'
        ? raw.redirectOnNativeBackToTab
        : DEFAULT_PIP_SETTINGS.redirectOnNativeBackToTab,
    redirectOnPausedNativeExit:
      typeof raw.redirectOnPausedNativeExit === 'boolean'
        ? raw.redirectOnPausedNativeExit
        : DEFAULT_PIP_SETTINGS.redirectOnPausedNativeExit,
    minVideoWidth:
      typeof raw.minVideoWidth === 'number' && Number.isFinite(raw.minVideoWidth)
        ? Math.max(50, Math.min(1920, Math.floor(raw.minVideoWidth)))
        : DEFAULT_PIP_SETTINGS.minVideoWidth,
    showIdleStatusButton:
      typeof raw.showIdleStatusButton === 'boolean'
        ? raw.showIdleStatusButton
        : DEFAULT_PIP_SETTINGS.showIdleStatusButton,
    excludedDomains:
      typeof raw.excludedDomains === 'string'
        ? parseExcludedDomains(raw.excludedDomains)
        : DEFAULT_PIP_SETTINGS.excludedDomains
  }
}

function parseActivePip(raw: JsonValue | null): ActivePipState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, JsonValue>
  if (
    typeof record.browserPageId !== 'string' ||
    typeof record.workspaceId !== 'string' ||
    typeof record.worktreeId !== 'string' ||
    typeof record.title !== 'string'
  ) {
    return null
  }
  return {
    browserPageId: record.browserPageId,
    workspaceId: record.workspaceId,
    workspaceName: typeof record.workspaceName === 'string' ? record.workspaceName : '',
    worktreeId: record.worktreeId,
    title: record.title,
    url: typeof record.url === 'string' ? record.url : '',
    paused: typeof record.paused === 'boolean' ? record.paused : false,
    startedAt: typeof record.startedAt === 'number' ? record.startedAt : Date.now()
  }
}

export class PipController {
  private readonly orca: OrcaWorkerApi
  private readonly browser: OrcaBrowserClient
  private readonly watchIntervalMs: number
  private readonly tabWatchIntervalMs: number

  private settings: PipSettings = { ...DEFAULT_PIP_SETTINGS }
  private currentWorkspaceId: string | null = null
  private currentWorkspaceName = ''
  private lastActiveTabId: string | null = null
  private activePip: ActivePipState | null = null
  private watcherTimer: ReturnType<typeof setInterval> | null = null
  private tabWatcherTimer: ReturnType<typeof setInterval> | null = null
  private pipPollInFlight = false
  private tabPollInFlight = false
  private operationQueue: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(
    orca: OrcaWorkerApi,
    browser: OrcaBrowserClient,
    options?: { watchIntervalMs?: number; tabWatchIntervalMs?: number }
  ) {
    this.orca = orca
    this.browser = browser
    this.watchIntervalMs = options?.watchIntervalMs ?? WATCHER_INTERVAL_MS
    this.tabWatchIntervalMs = options?.tabWatchIntervalMs ?? TAB_WATCHER_INTERVAL_MS
  }

  async init(): Promise<void> {
    await this.reloadSettings()

    try {
      const ctx = await this.orca.host.call('workspace.readContext')
      if (ctx?.workspaceId) {
        this.currentWorkspaceId = ctx.workspaceId
        this.currentWorkspaceName = ctx.displayName || ctx.branch || ''
      }
    } catch (error) {
      this.orca.log(`Initial workspace.readContext failed: ${String(error)}`)
    }

    try {
      const saved = parseActivePip(await this.orca.storage.get(STORAGE_KEY_ACTIVE_PIP))
      if (saved) {
        const status = await this.browser.checkPipActive(saved.browserPageId)
        if (status?.active) {
          this.activePip = {
            ...saved,
            paused: status.paused ?? saved.paused
          }
          this.startWatcher()
        } else {
          await this.orca.storage.delete(STORAGE_KEY_ACTIVE_PIP)
        }
      }
    } catch (error) {
      this.orca.log(`Restore activePip failed: ${String(error)}`)
    }

    if (this.currentWorkspaceId) {
      this.lastActiveTabId = await this.readActiveTabId(this.currentWorkspaceId)
    }

    this.syncTabWatcher()
    await this.syncStatusBar()
  }

  dispose(): void {
    this.disposed = true
    this.stopWatcher()
    this.stopTabWatcher()
  }

  async reloadSettings(): Promise<void> {
    try {
      const raw = await this.orca.settings.get()
      this.settings = parseSettings(raw)
    } catch {
      this.settings = { ...DEFAULT_PIP_SETTINGS }
    }
    this.syncTabWatcher()
    await this.syncStatusBar()
  }

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    let result!: T
    let failure: unknown
    let failed = false

    const next = this.operationQueue.then(async () => {
      if (this.disposed) return
      try {
        result = await task()
      } catch (err) {
        failed = true
        failure = err
      }
    })

    this.operationQueue = next.catch(() => undefined)
    return next.then(() => {
      if (failed) throw failure
      return result
    })
  }

  handleWorkspaceChanged(
    context: { workspaceId?: string; branch: string; displayName: string } | null
  ): Promise<void> {
    return this.enqueue(async () => {
      const nextWorkspaceId = context?.workspaceId ?? null
      const nextWorkspaceName = context?.displayName || context?.branch || ''

      // Ignore terminal open/close/rename events within the same workspace.
      if (nextWorkspaceId === this.currentWorkspaceId) {
        if (nextWorkspaceName) this.currentWorkspaceName = nextWorkspaceName
        return
      }

      const previousWorkspaceId = this.currentWorkspaceId
      const previousWorkspaceName = this.currentWorkspaceName
      this.currentWorkspaceId = nextWorkspaceId
      this.currentWorkspaceName = nextWorkspaceName
      this.lastActiveTabId = nextWorkspaceId ? await this.readActiveTabId(nextWorkspaceId) : null

      if (!previousWorkspaceId || !nextWorkspaceId) return

      // Case 1: Returned to the workspace that owns the currently floating PiP video.
      if (this.activePip && (await this.isSameWorkspace(nextWorkspaceId, this.activePip))) {
        const stillActive = await this.browser.checkPipActive(this.activePip.browserPageId)
        if (!stillActive?.active) {
          await this.clearActivePip()
        } else if (this.settings.autoExitOnReturn) {
          // If autoPipOnTabSwitch is enabled, only auto-exit when the video tab itself is active.
          const shouldExit =
            !this.settings.autoPipOnTabSwitch ||
            this.lastActiveTabId === null ||
            this.lastActiveTabId === this.activePip.browserPageId
          if (shouldExit) {
            await this.browser.exitPip(this.activePip.browserPageId)
            await this.clearActivePip()
          }
        }
        return
      }

      // Case 2: Left a workspace — check for a playing HTML5 video (or an already manual PiP).
      const candidate = await this.findBestVideoInWorkspace(
        previousWorkspaceId,
        this.settings.onlyWhenPlaying,
        true
      )
      if (!candidate) return

      const cleanTitle = cleanVideoTitle(
        candidate.inspection.title || candidate.tab.title,
        candidate.tab.url
      )

      // If the user manually entered PiP via right-click before switching, adopt it!
      if (candidate.inspection.isPip) {
        await this.setActivePip({
          browserPageId: candidate.tab.browserPageId,
          workspaceId: previousWorkspaceId,
          workspaceName: previousWorkspaceName || (await this.lookupWorkspaceName(previousWorkspaceId)),
          worktreeId: candidate.tab.worktreeId,
          title: cleanTitle,
          url: candidate.tab.url,
          paused: !candidate.inspection.isPlaying,
          startedAt: Date.now()
        })
        return
      }

      if (!this.settings.autoPipOnWorkspaceSwitch) return

      const res = await this.browser.enterPip(
        candidate.tab.browserPageId,
        this.settings.minVideoWidth,
        this.settings.onlyWhenPlaying
      )
      if (!res.ok) {
        this.orca.log(
          `Auto-PiP could not start on ${candidate.tab.browserPageId}: ${res.error ?? 'unknown'}`
        )
        return
      }

      await this.setActivePip({
        browserPageId: candidate.tab.browserPageId,
        workspaceId: previousWorkspaceId,
        workspaceName: previousWorkspaceName || (await this.lookupWorkspaceName(previousWorkspaceId)),
        worktreeId: candidate.tab.worktreeId,
        title: cleanTitle,
        url: candidate.tab.url,
        paused: !candidate.inspection.isPlaying,
        startedAt: Date.now()
      })
    })
  }

  togglePip(): Promise<string> {
    return this.enqueue(async () => {
      // If a PiP is already active, exit it cleanly.
      if (this.activePip) {
        const status = await this.browser.checkPipActive(this.activePip.browserPageId)
        if (status?.active) {
          await this.browser.exitPip(this.activePip.browserPageId)
          await this.clearActivePip()
          return 'Picture-in-Picture fermé.'
        }
        await this.clearActivePip()
      }

      const workspaceId = await this.ensureCurrentWorkspaceId()
      if (!workspaceId) {
        await this.notify('Universal PiP', 'Aucun workspace actif détecté.')
        return 'Aucun workspace actif.'
      }

      // Manual toggle works even on paused videos or excluded domains.
      const candidate = await this.findBestVideoInWorkspace(workspaceId, false, false)
      if (!candidate) {
        await this.notify(
          'Universal PiP',
          'Aucune vidéo HTML5 détectée dans les onglets ouverts de ce workspace.'
        )
        return 'Aucune vidéo HTML5 détectée.'
      }

      const res = await this.browser.enterPip(
        candidate.tab.browserPageId,
        this.settings.minVideoWidth,
        false
      )
      if (!res.ok) {
        await this.notify(
          'Universal PiP',
          `Impossible d'activer le Picture-in-Picture (${res.error ?? 'erreur inconnue'}).`
        )
        return `Échec PiP : ${res.error ?? 'inconnu'}`
      }

      const cleanTitle = cleanVideoTitle(
        candidate.inspection.title || candidate.tab.title,
        candidate.tab.url
      )
      await this.setActivePip({
        browserPageId: candidate.tab.browserPageId,
        workspaceId,
        workspaceName: this.currentWorkspaceName || (await this.lookupWorkspaceName(workspaceId)),
        worktreeId: candidate.tab.worktreeId,
        title: cleanTitle,
        url: candidate.tab.url,
        paused: !candidate.inspection.isPlaying,
        startedAt: Date.now()
      })
      return `Picture-in-Picture activé : ${cleanTitle}`
    })
  }

  togglePlayPause(): Promise<string> {
    return this.enqueue(async () => {
      if (!this.activePip) {
        return 'Aucune vidéo en Picture-in-Picture.'
      }
      const res = await this.browser.togglePlayPause(this.activePip.browserPageId)
      if (!res.ok) {
        const status = await this.browser.checkPipActive(this.activePip.browserPageId)
        if (!status?.active) {
          await this.clearActivePip()
          return 'Picture-in-Picture déjà fermé.'
        }
        return 'Impossible de changer la lecture.'
      }
      if (typeof res.paused === 'boolean' && res.paused !== this.activePip.paused) {
        this.activePip = { ...this.activePip, paused: res.paused }
        await this.orca.storage.set(STORAGE_KEY_ACTIVE_PIP, { ...this.activePip })
        await this.syncStatusBar()
      }
      return res.paused ? 'Vidéo en pause.' : 'Lecture reprise.'
    })
  }

  returnToVideo(): Promise<string> {
    return this.enqueue(async () => {
      if (!this.activePip) {
        return 'Aucune vidéo en Picture-in-Picture.'
      }

      const target = this.activePip
      const targetWorkspaceId = await this.resolveWorkspaceListId(target.workspaceId, target.worktreeId)
      if (targetWorkspaceId) {
        try {
          await this.orca.host.call('workspace.open', { workspaceId: targetWorkspaceId })
        } catch (error) {
          this.orca.log(`workspace.open failed: ${String(error)}`)
        }
      }

      await this.browser.focusTab(target.browserPageId)
      this.lastActiveTabId = target.browserPageId

      if (this.settings.autoExitOnJumpBack) {
        await this.browser.exitPip(target.browserPageId)
        await this.clearActivePip()
      }

      return `Retour sur : ${target.title}`
    })
  }

  closePip(): Promise<string> {
    return this.enqueue(async () => {
      if (!this.activePip) {
        return 'Aucune fenêtre Picture-in-Picture active.'
      }
      await this.browser.exitPip(this.activePip.browserPageId)
      await this.clearActivePip()
      return 'Picture-in-Picture fermé.'
    })
  }

  toggleAutoPip(): Promise<string> {
    return this.enqueue(async () => {
      const nextValue = !this.settings.autoPipOnWorkspaceSwitch
      await this.orca.settings.set('autoPipOnWorkspaceSwitch', nextValue)
      this.settings.autoPipOnWorkspaceSwitch = nextValue
      await this.syncStatusBar()
      const label = nextValue
        ? 'Auto-PiP workspaces activé'
        : 'Auto-PiP workspaces désactivé'
      await this.notify('Universal PiP', label)
      return label
    })
  }

  toggleAutoPipOnTabSwitch(): Promise<string> {
    return this.enqueue(async () => {
      const nextValue = !this.settings.autoPipOnTabSwitch
      await this.orca.settings.set('autoPipOnTabSwitch', nextValue)
      this.settings.autoPipOnTabSwitch = nextValue
      this.syncTabWatcher()
      await this.syncStatusBar()
      const label = nextValue
        ? 'Auto-PiP onglets activé'
        : 'Auto-PiP onglets désactivé'
      await this.notify('Universal PiP', label)
      return label
    })
  }

  async pollPipHealth(): Promise<void> {
    if (this.disposed || this.pipPollInFlight || !this.activePip) return
    this.pipPollInFlight = true
    try {
      const current = this.activePip
      const status = await this.browser.checkPipActive(current.browserPageId)
      if (!status || this.disposed || !this.activePip || this.activePip.browserPageId !== current.browserPageId) {
        return
      }
      if (!status.active) {
        if (status.leaveReason === 'pending') {
          return
        }
        const shouldRedirect =
          this.settings.redirectOnNativeBackToTab &&
          (status.leaveReason === 'back_to_tab' ||
            (status.leaveReason === 'leave_while_paused' &&
              this.settings.redirectOnPausedNativeExit))
        if (shouldRedirect) {
          await this.enqueue(async () => {
            if (!this.activePip || this.activePip.browserPageId !== current.browserPageId) return
            const target = this.activePip
            const targetWorkspaceId = await this.resolveWorkspaceListId(
              target.workspaceId,
              target.worktreeId
            )
            if (targetWorkspaceId) {
              try {
                await this.orca.host.call('workspace.open', { workspaceId: targetWorkspaceId })
              } catch (error) {
                this.orca.log(`Back-to-tab workspace.open failed: ${String(error)}`)
              }
            }
            await this.browser.focusTab(target.browserPageId)
            this.lastActiveTabId = target.browserPageId
            await this.clearActivePip()
          })
          return
        }
        await this.enqueue(async () => {
          if (!this.activePip || this.activePip.browserPageId !== current.browserPageId) return
          await this.clearActivePip()
        })
        return
      }
      const latestTitle = cleanVideoTitle(status.title || current.title, current.url)
      const latestPaused = status.paused ?? current.paused
      if ((latestTitle && latestTitle !== current.title) || latestPaused !== current.paused) {
        this.activePip = { ...current, title: latestTitle || current.title, paused: latestPaused }
        await this.orca.storage.set(STORAGE_KEY_ACTIVE_PIP, { ...this.activePip })
        await this.syncStatusBar()
      }
    } finally {
      this.pipPollInFlight = false
    }
  }

  async pollTabSwitch(): Promise<void> {
    if (this.disposed || this.tabPollInFlight || !this.settings.autoPipOnTabSwitch) return
    if (!this.currentWorkspaceId) return

    this.tabPollInFlight = true
    try {
      await this.enqueue(async () => {
        if (this.disposed || !this.settings.autoPipOnTabSwitch || !this.currentWorkspaceId) return

        const workspaceId = this.currentWorkspaceId
        const tabs = await this.browser.listLoadedTabs()
        const wsPath = await this.lookupWorkspacePath(workspaceId)
        const wsTabs = tabs.filter((tab) => workspacesMatch(workspaceId, tab.worktreeId, wsPath))
        const activeTab = wsTabs.find((tab) => tab.active)
        if (!activeTab) return

        if (this.lastActiveTabId === null) {
          this.lastActiveTabId = activeTab.browserPageId
          return
        }

        if (activeTab.browserPageId === this.lastActiveTabId) return

        const previousTabId = this.lastActiveTabId
        this.lastActiveTabId = activeTab.browserPageId

        // Case 1: Switched back onto the tab whose video is currently in PiP.
        if (this.activePip && activeTab.browserPageId === this.activePip.browserPageId) {
          const stillActive = await this.browser.checkPipActive(this.activePip.browserPageId)
          if (!stillActive?.active) {
            await this.clearActivePip()
          } else if (this.settings.autoExitOnReturn) {
            await this.browser.exitPip(this.activePip.browserPageId)
            await this.clearActivePip()
          }
          return
        }

        // Case 2: Left a loaded tab in the same workspace — check if it has an eligible HTML5 video.
        const previousTab = wsTabs.find((tab) => tab.browserPageId === previousTabId)
        if (!previousTab) return

        const inspection = await this.browser.inspectTab(
          previousTab.browserPageId,
          this.settings.minVideoWidth
        )
        if (!inspection || !inspection.found) return

        const cleanTitle = cleanVideoTitle(inspection.title || previousTab.title, previousTab.url)

        if (inspection.isPip) {
          await this.setActivePip({
            browserPageId: previousTab.browserPageId,
            workspaceId,
            workspaceName: this.currentWorkspaceName || (await this.lookupWorkspaceName(workspaceId)),
            worktreeId: previousTab.worktreeId,
            title: cleanTitle,
            url: previousTab.url,
            paused: !inspection.isPlaying,
            startedAt: Date.now()
          })
          return
        }

        if (isUrlExcluded(previousTab.url, this.settings.excludedDomains)) return
        if (this.settings.onlyWhenPlaying && !inspection.isPlaying) return

        const res = await this.browser.enterPip(
          previousTab.browserPageId,
          this.settings.minVideoWidth,
          this.settings.onlyWhenPlaying
        )
        if (!res.ok) {
          this.orca.log(
            `Auto-PiP on tab switch could not start on ${previousTab.browserPageId}: ${res.error ?? 'unknown'}`
          )
          return
        }

        await this.setActivePip({
          browserPageId: previousTab.browserPageId,
          workspaceId,
          workspaceName: this.currentWorkspaceName || (await this.lookupWorkspaceName(workspaceId)),
          worktreeId: previousTab.worktreeId,
          title: cleanTitle,
          url: previousTab.url,
          paused: !inspection.isPlaying,
          startedAt: Date.now()
        })
      })
    } finally {
      this.tabPollInFlight = false
    }
  }

  private syncTabWatcher(): void {
    if (this.disposed || !this.settings.autoPipOnTabSwitch || this.tabWatchIntervalMs <= 0) {
      this.stopTabWatcher()
      return
    }
    if (this.tabWatcherTimer) return
    this.tabWatcherTimer = setInterval(() => {
      void this.pollTabSwitch()
    }, this.tabWatchIntervalMs)
  }

  private stopTabWatcher(): void {
    if (this.tabWatcherTimer) {
      clearInterval(this.tabWatcherTimer)
      this.tabWatcherTimer = null
    }
  }

  private async readActiveTabId(workspaceId: string): Promise<string | null> {
    const tabs = await this.browser.listLoadedTabs()
    const wsPath = await this.lookupWorkspacePath(workspaceId)
    const active = tabs.find(
      (tab) => tab.active && workspacesMatch(workspaceId, tab.worktreeId, wsPath)
    )
    return active?.browserPageId ?? null
  }

  private startWatcher(): void {
    this.stopWatcher()
    if (this.watchIntervalMs <= 0) return
    this.watcherTimer = setInterval(() => {
      void this.pollPipHealth()
    }, this.watchIntervalMs)
  }

  private stopWatcher(): void {
    if (this.watcherTimer) {
      clearInterval(this.watcherTimer)
      this.watcherTimer = null
    }
  }

  private async setActivePip(state: ActivePipState): Promise<void> {
    this.activePip = state
    await this.orca.storage.set(STORAGE_KEY_ACTIVE_PIP, { ...state })
    this.startWatcher()
    await this.syncStatusBar()
  }

  private async clearActivePip(): Promise<void> {
    this.activePip = null
    this.stopWatcher()
    await this.orca.storage.delete(STORAGE_KEY_ACTIVE_PIP)
    await this.syncStatusBar()
  }

  private async syncStatusBar(): Promise<void> {
    if (this.disposed) return
    try {
      if (this.activePip) {
        const shortTitle = truncateText(this.activePip.title, MAX_STATUS_TITLE_LEN)
        const wsSuffix = this.activePip.workspaceName ? ` (${this.activePip.workspaceName})` : ''
        await Promise.all([
          this.orca.host.call('statusBar.update', {
            id: 'pip-main',
            visible: false
          }),
          this.orca.host.call('statusBar.update', {
            id: 'pip-return',
            visible: true,
            text: `PiP · ${shortTitle}`,
            icon: 'play',
            tone: 'accent',
            tooltip: truncateText(
              `Cliquer pour revenir sur la vidéo${wsSuffix} : ${this.activePip.title}`,
              250
            )
          }),
          this.orca.host.call('statusBar.update', {
            id: 'pip-play-pause',
            visible: true,
            text: '',
            icon: this.activePip.paused ? 'play' : 'pause',
            tone: 'neutral',
            tooltip: this.activePip.paused
              ? 'Reprendre la lecture de la vidéo en PiP'
              : 'Mettre en pause la vidéo en PiP'
          }),
          this.orca.host.call('statusBar.update', {
            id: 'pip-close',
            visible: true,
            text: '',
            icon: 'close',
            tone: 'neutral',
            tooltip: 'Fermer la fenêtre Picture-in-Picture'
          })
        ])
      } else {
        const wsAuto = this.settings.autoPipOnWorkspaceSwitch ? 'ON' : 'OFF'
        const tabAuto = this.settings.autoPipOnTabSwitch ? 'ON' : 'OFF'
        await Promise.all([
          this.orca.host.call('statusBar.update', {
            id: 'pip-main',
            visible: this.settings.showIdleStatusButton,
            text: 'PiP',
            icon: 'play',
            tone: 'neutral',
            tooltip: `Picture-in-Picture (Workspaces: ${wsAuto}, Onglets: ${tabAuto}) · Cliquer pour détacher la vidéo active (Ctrl+Shift+Y)`
          }),
          this.orca.host.call('statusBar.update', {
            id: 'pip-return',
            visible: false
          }),
          this.orca.host.call('statusBar.update', {
            id: 'pip-play-pause',
            visible: false
          }),
          this.orca.host.call('statusBar.update', {
            id: 'pip-close',
            visible: false
          })
        ])
      }
    } catch (error) {
      this.orca.log(`statusBar.update failed: ${String(error)}`)
    }
  }

  private async ensureCurrentWorkspaceId(): Promise<string | null> {
    if (this.currentWorkspaceId) return this.currentWorkspaceId
    try {
      const ctx = await this.orca.host.call('workspace.readContext')
      if (ctx?.workspaceId) {
        this.currentWorkspaceId = ctx.workspaceId
        this.currentWorkspaceName = ctx.displayName || ctx.branch || ''
        return ctx.workspaceId
      }
    } catch {
      // Ignored.
    }
    return null
  }

  private async listWorkspaces(): Promise<WorkspaceDescriptor[]> {
    try {
      const res = await this.orca.host.call('workspace.list')
      return res.workspaces.map((ws) => ({
        id: ws.id,
        name: ws.name,
        path: ws.path
      }))
    } catch {
      return []
    }
  }

  private async lookupWorkspacePath(workspaceId: string): Promise<string | undefined> {
    const workspaces = await this.listWorkspaces()
    return workspaces.find((ws) => ws.id === workspaceId)?.path
  }

  private async lookupWorkspaceName(workspaceId: string): Promise<string> {
    const workspaces = await this.listWorkspaces()
    return workspaces.find((ws) => ws.id === workspaceId)?.name ?? ''
  }

  private async resolveWorkspaceListId(
    workspaceId: string,
    worktreeId: string
  ): Promise<string | null> {
    const workspaces = await this.listWorkspaces()
    const exact = workspaces.find((ws) => ws.id === workspaceId || ws.id === worktreeId)
    if (exact) return exact.id

    const byPath = workspaces.find(
      (ws) =>
        workspacesMatch(workspaceId, worktreeId, ws.path) ||
        workspacesMatch(ws.id, worktreeId, ws.path)
    )
    return byPath?.id ?? workspaceId
  }

  private async isSameWorkspace(workspaceId: string, pip: ActivePipState): Promise<boolean> {
    if (workspaceId === pip.workspaceId || workspaceId === pip.worktreeId) return true
    const wsPath = await this.lookupWorkspacePath(workspaceId)
    return workspacesMatch(workspaceId, pip.worktreeId, wsPath)
  }

  private async findBestVideoInWorkspace(
    workspaceId: string,
    onlyPlaying: boolean,
    respectExclusions: boolean
  ): Promise<TabVideoCandidate | null> {
    const tabs = await this.browser.listLoadedTabs()
    if (tabs.length === 0) return null

    const wsPath = await this.lookupWorkspacePath(workspaceId)
    const matchingTabs = tabs.filter((tab) => {
      if (!workspacesMatch(workspaceId, tab.worktreeId, wsPath)) return false
      if (respectExclusions && isUrlExcluded(tab.url, this.settings.excludedDomains)) return false
      return true
    })
    if (matchingTabs.length === 0) return null

    // Inspect active tab first, then all other loaded tabs in this workspace in parallel.
    const sortedTabs = [...matchingTabs].sort((a, b) => Number(b.active) - Number(a.active))
    const inspections = await Promise.all(
      sortedTabs.map(async (tab) => {
        const inspection = await this.browser.inspectTab(
          tab.browserPageId,
          this.settings.minVideoWidth
        )
        return inspection && inspection.found ? { tab, inspection } : null
      })
    )

    const candidates = inspections.filter((item): item is TabVideoCandidate => item !== null)
    if (candidates.length === 0) return null

    // Always prefer a video already in PiP so we adopt manual PiP seamlessly.
    const manualPip = candidates.find((c) => c.inspection.isPip)
    if (manualPip) return manualPip

    const eligible = onlyPlaying ? candidates.filter((c) => c.inspection.isPlaying) : candidates
    if (eligible.length === 0) return null

    eligible.sort((a, b) => {
      if (a.inspection.isPlaying !== b.inspection.isPlaying) {
        return a.inspection.isPlaying ? -1 : 1
      }
      if (a.tab.active !== b.tab.active) {
        return a.tab.active ? -1 : 1
      }
      if (a.inspection.muted !== b.inspection.muted) {
        return a.inspection.muted ? 1 : -1
      }
      return b.inspection.width * b.inspection.height - a.inspection.width * a.inspection.height
    })

    return eligible[0]
  }

  private async notify(title: string, body: string): Promise<void> {
    try {
      await this.orca.host.call('notifications.show', { title, body })
    } catch {
      // Notifications are best-effort.
    }
  }
}
