import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  cleanVideoTitle,
  isUrlExcluded,
  parseExcludedDomains,
  workspacesMatch
} from './pip-controller.ts'
import type {
  BrowserTab,
  EnterPipResult,
  OrcaBrowserClient,
  PipLeaveReason,
  PipStatusCheck,
  VideoInspection
} from './types.ts'
import * as workerModule from './worker.ts'

class FakeBrowserClient implements OrcaBrowserClient {
  tabs: BrowserTab[] = []
  inspections = new Map<string, VideoInspection>()
  pipActivePages = new Set<string>()
  nextLeaveReason = new Map<string, PipLeaveReason>()
  enterCalls: string[] = []
  exitCalls: string[] = []
  focusCalls: string[] = []

  async listLoadedTabs(): Promise<BrowserTab[]> {
    return this.tabs.filter((t) => t.loaded)
  }

  async inspectTab(pageId: string): Promise<VideoInspection | null> {
    const info = this.inspections.get(pageId)
    if (!info) return null
    return { ...info, isPip: info.isPip || this.pipActivePages.has(pageId) }
  }

  async enterPip(pageId: string): Promise<EnterPipResult> {
    this.enterCalls.push(pageId)
    this.pipActivePages.add(pageId)
    return { ok: true, width: 420, height: 236 }
  }

  async checkPipActive(pageId: string): Promise<PipStatusCheck | null> {
    const info = this.inspections.get(pageId)
    const active = this.pipActivePages.has(pageId)
    const leaveReason = active ? null : (this.nextLeaveReason.get(pageId) ?? null)
    if (!active && leaveReason !== 'pending') {
      this.nextLeaveReason.delete(pageId)
    }
    return {
      active,
      paused: info ? !info.isPlaying : null,
      title: info?.title ?? '',
      leaveReason
    }
  }

  async togglePlayPause(pageId: string): Promise<{ ok: boolean; paused: boolean | null }> {
    const info = this.inspections.get(pageId)
    if (!info || !this.pipActivePages.has(pageId)) {
      return { ok: false, paused: null }
    }
    info.isPlaying = !info.isPlaying
    return { ok: true, paused: !info.isPlaying }
  }

  async exitPip(pageId: string): Promise<boolean> {
    this.exitCalls.push(pageId)
    return this.pipActivePages.delete(pageId)
  }

  async focusTab(pageId: string): Promise<boolean> {
    this.focusCalls.push(pageId)
    return true
  }
}

const WS_A = 'repoA::C:/Labs/project-a'
const WS_B = 'repoB::C:/Labs/project-b'

function createBaseHost(overrides?: Parameters<typeof mockHost>[0]) {
  return mockHost({
    capabilities: [
      'workspace:read',
      'workspace:write',
      'settings:own',
      'storage:own',
      'notifications:show'
    ],
    results: {
      'workspace.readContext': {
        workspaceId: WS_A,
        branch: 'main',
        displayName: 'project-a',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: WS_A,
            kind: 'worktree',
            name: 'project-a',
            path: 'C:/Labs/project-a',
            branch: 'main',
            hostId: 'local'
          },
          {
            id: WS_B,
            kind: 'worktree',
            name: 'project-b',
            path: 'C:/Labs/project-b',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    },
    ...overrides
  })
}

afterEach(() => {
  workerModule.__setBrowserFactoryForTesting(null)
})

test('cleanVideoTitle strips notification prefixes and platform suffixes', () => {
  assert.equal(
    cleanVideoTitle('(318) Comment Coca-Cola a racheté le Père Noël ? - YouTube', 'https://youtube.com/watch?v=1'),
    'Comment Coca-Cola a racheté le Père Noël ?'
  )
  assert.equal(cleanVideoTitle('', 'https://www.vimeo.com/123'), 'vimeo.com')
})

test('workspacesMatch matches identical ids and equivalent Windows/POSIX paths', () => {
  assert.equal(workspacesMatch(WS_A, WS_A), true)
  assert.equal(workspacesMatch('folder:1', 'repoA::C:/Labs/project-a', 'C:\\Labs\\project-a\\'), true)
  assert.equal(workspacesMatch(WS_A, WS_B), false)
})

test('auto-triggers PiP when leaving a workspace with a playing HTML5 video and auto-exits on return', async () => {
  const browser = new FakeBrowserClient()
  browser.tabs = [
    {
      browserPageId: 'page-yt',
      url: 'https://www.youtube.com/watch?v=abc',
      title: '(12) Super Vidéo - YouTube',
      active: true,
      loaded: true,
      worktreeId: WS_A
    }
  ]
  browser.inspections.set('page-yt', {
    found: true,
    isPlaying: true,
    isPip: false,
    title: '(12) Super Vidéo - YouTube',
    width: 1280,
    height: 720,
    muted: false
  })
  workerModule.__setBrowserFactoryForTesting(() => browser)

  const host = createBaseHost()
  const worker = await mountWorker(workerModule, { host })

  // Terminal change within same workspace should NOT trigger PiP.
  await worker.emit('workspace.changed', {
    context: { workspaceId: WS_A, branch: 'main', displayName: 'project-a', terminals: [{ id: 't1' }] }
  })
  assert.deepEqual(browser.enterCalls, [])

  // Switch to workspace B -> PiP starts automatically.
  await worker.emit('workspace.changed', {
    context: { workspaceId: WS_B, branch: 'main', displayName: 'project-b', terminals: [] }
  })
  assert.deepEqual(browser.enterCalls, ['page-yt'])

  const statusUpdates = host.callsOf('statusBar.update') as Array<{
    id?: string
    visible?: boolean
    text?: string
  }>
  const returnItem = statusUpdates.filter((c) => c.id === 'pip-return').at(-1)
  assert.equal(returnItem?.visible, true)
  assert.match(String(returnItem?.text), /Super Vidéo/)

  // Return to workspace A -> autoExitOnReturn closes PiP cleanly.
  await worker.emit('workspace.changed', {
    context: { workspaceId: WS_A, branch: 'main', displayName: 'project-a', terminals: [] }
  })
  assert.deepEqual(browser.exitCalls, ['page-yt'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('ignores paused videos on workspace switch when onlyWhenPlaying is true, but manual togglePip works', async () => {
  const browser = new FakeBrowserClient()
  browser.tabs = [
    {
      browserPageId: 'page-vimeo',
      url: 'https://vimeo.com/999',
      title: 'Cours Design - Vimeo',
      active: true,
      loaded: true,
      worktreeId: WS_A
    }
  ]
  browser.inspections.set('page-vimeo', {
    found: true,
    isPlaying: false,
    isPip: false,
    title: 'Cours Design - Vimeo',
    width: 960,
    height: 540,
    muted: false
  })
  workerModule.__setBrowserFactoryForTesting(() => browser)

  const host = createBaseHost({ settings: { onlyWhenPlaying: true } })
  const worker = await mountWorker(workerModule, { host })

  await worker.emit('workspace.changed', {
    context: { workspaceId: WS_B, branch: 'main', displayName: 'project-b', terminals: [] }
  })
  assert.deepEqual(browser.enterCalls, [])

  // Return to WS_A and manually toggle PiP -> works even while paused.
  await worker.emit('workspace.changed', {
    context: { workspaceId: WS_A, branch: 'main', displayName: 'project-a', terminals: [] }
  })
  const toggleMsg = await worker.command('togglePip')
  assert.match(String(toggleMsg), /Cours Design/)
  assert.deepEqual(browser.enterCalls, ['page-vimeo'])

  // Second manual toggle closes PiP.
  await worker.command('togglePip')
  assert.deepEqual(browser.exitCalls, ['page-vimeo'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('adopts manually activated PiP and returnToVideo jumps back to source workspace and tab', async () => {
  const browser = new FakeBrowserClient()
  browser.tabs = [
    {
      browserPageId: 'page-manual',
      url: 'https://www.twitch.tv/live',
      title: 'Live Coding - Twitch',
      active: true,
      loaded: true,
      worktreeId: WS_A
    }
  ]
  browser.inspections.set('page-manual', {
    found: true,
    isPlaying: true,
    isPip: true,
    title: 'Live Coding - Twitch',
    width: 1280,
    height: 720,
    muted: false
  })
  browser.pipActivePages.add('page-manual')
  workerModule.__setBrowserFactoryForTesting(() => browser)

  const host = createBaseHost({ settings: { autoPipOnWorkspaceSwitch: false } })
  const worker = await mountWorker(workerModule, { host })

  // Even with autoPip OFF, switching away adopts an already-active manual PiP!
  await worker.emit('workspace.changed', {
    context: { workspaceId: WS_B, branch: 'main', displayName: 'project-b', terminals: [] }
  })
  assert.deepEqual(browser.enterCalls, [])

  // Clicking "Retour vidéo" opens WS_A, focuses the tab, and exits PiP.
  await worker.command('returnToVideo')
  const openCalls = host.callsOf('workspace.open') as Array<{ workspaceId: string }>
  assert.equal(openCalls.length, 1)
  assert.equal(openCalls[0].workspaceId, WS_A)
  assert.deepEqual(browser.focusCalls, ['page-manual'])
  assert.deepEqual(browser.exitCalls, ['page-manual'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('closePip and toggleAutoPip commands update state and settings cleanly', async () => {
  const browser = new FakeBrowserClient()
  browser.tabs = [
    {
      browserPageId: 'page-1',
      url: 'https://www.youtube.com/watch?v=xyz',
      title: 'Tuto Orca - YouTube',
      active: true,
      loaded: true,
      worktreeId: WS_A
    }
  ]
  browser.inspections.set('page-1', {
    found: true,
    isPlaying: true,
    isPip: false,
    title: 'Tuto Orca - YouTube',
    width: 1280,
    height: 720,
    muted: false
  })
  workerModule.__setBrowserFactoryForTesting(() => browser)

  const host = createBaseHost()
  const worker = await mountWorker(workerModule, { host })

  await worker.command('togglePip')
  assert.deepEqual(browser.enterCalls, ['page-1'])

  await worker.command('closePip')
  assert.deepEqual(browser.exitCalls, ['page-1'])

  const autoMsg = await worker.command('toggleAutoPip')
  assert.equal(autoMsg, 'Auto-PiP workspaces désactivé')
  assert.equal(host.data().settings.autoPipOnWorkspaceSwitch, false)

  const autoTabMsg = await worker.command('toggleAutoPipOnTabSwitch')
  assert.equal(autoTabMsg, 'Auto-PiP onglets désactivé')
  assert.equal(host.data().settings.autoPipOnTabSwitch, false)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('parseExcludedDomains and isUrlExcluded handle subdomains and formatting', () => {
  const domains = parseExcludedDomains('https://www.Figma.com/files\ncanva.com, loom.com;')
  assert.deepEqual(domains, ['figma.com', 'canva.com', 'loom.com'])
  assert.equal(isUrlExcluded('https://app.figma.com/design/123', domains), true)
  assert.equal(isUrlExcluded('https://www.youtube.com/watch?v=1', domains), false)
})

test('skips excluded domains on auto-PiP and toggles play/pause from status bar', async () => {
  const browser = new FakeBrowserClient()
  browser.tabs = [
    {
      browserPageId: 'page-excluded',
      url: 'https://app.figma.com/file/demo',
      title: 'Prototype - Figma',
      active: true,
      loaded: true,
      worktreeId: WS_A
    }
  ]
  browser.inspections.set('page-excluded', {
    found: true,
    isPlaying: true,
    isPip: false,
    title: 'Prototype - Figma',
    width: 1280,
    height: 720,
    muted: false
  })
  workerModule.__setBrowserFactoryForTesting(() => browser)

  const host = createBaseHost({ settings: { excludedDomains: 'figma.com' } })
  const worker = await mountWorker(workerModule, { host })

  // Auto-PiP ignores excluded domain.
  await worker.emit('workspace.changed', {
    context: { workspaceId: WS_B, branch: 'main', displayName: 'project-b', terminals: [] }
  })
  assert.deepEqual(browser.enterCalls, [])

  // Manual togglePip still works even on excluded domain.
  await worker.emit('workspace.changed', {
    context: { workspaceId: WS_A, branch: 'main', displayName: 'project-a', terminals: [] }
  })
  await worker.command('togglePip')
  assert.deepEqual(browser.enterCalls, ['page-excluded'])

  // Play/Pause toggles playback and updates status bar icon.
  const pauseMsg = await worker.command('togglePlayPause')
  assert.equal(pauseMsg, 'Vidéo en pause.')
  const updatesAfterPause = (
    host.callsOf('statusBar.update') as Array<{ id?: string; icon?: string }>
  ).filter((c) => c.id === 'pip-play-pause')
  assert.equal(updatesAfterPause.at(-1)?.icon, 'play')

  const playMsg = await worker.command('togglePlayPause')
  assert.equal(playMsg, 'Lecture reprise.')
  const updatesAfterPlay = (
    host.callsOf('statusBar.update') as Array<{ id?: string; icon?: string }>
  ).filter((c) => c.id === 'pip-play-pause')
  assert.equal(updatesAfterPlay.at(-1)?.icon, 'pause')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('auto-triggers PiP when switching browser tabs in the same workspace and exits on return', async () => {
  const browser = new FakeBrowserClient()
  browser.tabs = [
    {
      browserPageId: 'tab-yt',
      url: 'https://www.youtube.com/watch?v=demo',
      title: 'Conférence IA - YouTube',
      active: true,
      loaded: true,
      worktreeId: WS_A
    },
    {
      browserPageId: 'tab-docs',
      url: 'https://docs.example.com',
      title: 'Docs',
      active: false,
      loaded: true,
      worktreeId: WS_A
    }
  ]
  browser.inspections.set('tab-yt', {
    found: true,
    isPlaying: true,
    isPip: false,
    title: 'Conférence IA - YouTube',
    width: 1280,
    height: 720,
    muted: false
  })
  workerModule.__setBrowserFactoryForTesting(() => browser)

  const host = createBaseHost({ settings: { autoPipOnTabSwitch: true } })
  const worker = await mountWorker(workerModule, { host })
  const controller = workerModule.__getActiveControllerForTesting()
  assert.ok(controller)

  // Switch from tab-yt to tab-docs within WS_A.
  browser.tabs[0].active = false
  browser.tabs[1].active = true
  await controller.pollTabSwitch()
  assert.deepEqual(browser.enterCalls, ['tab-yt'])

  // Switch workspace to WS_B and back to WS_A while tab-docs is still active -> PiP stays open!
  await worker.emit('workspace.changed', {
    context: { workspaceId: WS_B, branch: 'main', displayName: 'project-b', terminals: [] }
  })
  await worker.emit('workspace.changed', {
    context: { workspaceId: WS_A, branch: 'main', displayName: 'project-a', terminals: [] }
  })
  assert.deepEqual(browser.exitCalls, [])

  // Switch back to tab-yt inside WS_A -> autoExitOnReturn closes PiP!
  browser.tabs[0].active = true
  browser.tabs[1].active = false
  await controller.pollTabSwitch()
  assert.deepEqual(browser.exitCalls, ['tab-yt'])

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('redirects to source workspace and tab when native Back to tab is clicked, ignores Close', async () => {
  const browser = new FakeBrowserClient()
  browser.tabs = [
    {
      browserPageId: 'tab-yt',
      url: 'https://www.youtube.com/watch?v=demo',
      title: 'Vidéo Live - YouTube',
      active: true,
      loaded: true,
      worktreeId: WS_A
    }
  ]
  browser.inspections.set('tab-yt', {
    found: true,
    isPlaying: true,
    isPip: false,
    title: 'Vidéo Live - YouTube',
    width: 1280,
    height: 720,
    muted: false
  })
  workerModule.__setBrowserFactoryForTesting(() => browser)

  const host = createBaseHost({ settings: { redirectOnNativeBackToTab: true } })
  const worker = await mountWorker(workerModule, { host })
  const controller = workerModule.__getActiveControllerForTesting()
  assert.ok(controller)

  // Switch to WS_B so PiP starts on tab-yt.
  await worker.emit('workspace.changed', {
    context: { workspaceId: WS_B, branch: 'main', displayName: 'project-b', terminals: [] }
  })
  assert.deepEqual(browser.enterCalls, ['tab-yt'])

  // Simulate transient 80ms pending window -> should NOT clear or redirect yet.
  browser.pipActivePages.delete('tab-yt')
  browser.nextLeaveReason.set('tab-yt', 'pending')
  await controller.pollPipHealth()
  assert.equal(host.callsOf('workspace.open').length, 0)
  assert.deepEqual(browser.focusCalls, [])

  // Now native "Back to tab" finishes -> redirects to WS_A and focuses tab-yt!
  browser.nextLeaveReason.set('tab-yt', 'back_to_tab')
  await controller.pollPipHealth()
  const openCalls = host.callsOf('workspace.open') as Array<{ workspaceId: string }>
  assert.equal(openCalls.length, 1)
  assert.equal(openCalls[0].workspaceId, WS_A)
  assert.deepEqual(browser.focusCalls, ['tab-yt'])

  // Re-enter PiP manually, then simulate clicking native Close ("X") -> must NOT redirect.
  await worker.command('togglePip')
  browser.pipActivePages.delete('tab-yt')
  browser.nextLeaveReason.set('tab-yt', 'close')
  await controller.pollPipHealth()
  assert.equal(host.callsOf('workspace.open').length, 1)
  assert.deepEqual(browser.focusCalls, ['tab-yt'])

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('does not redirect on native Back to tab when redirectOnNativeBackToTab is false', async () => {
  const browser = new FakeBrowserClient()
  browser.tabs = [
    {
      browserPageId: 'tab-yt',
      url: 'https://www.youtube.com/watch?v=demo',
      title: 'Vidéo - YouTube',
      active: true,
      loaded: true,
      worktreeId: WS_A
    }
  ]
  browser.inspections.set('tab-yt', {
    found: true,
    isPlaying: true,
    isPip: false,
    title: 'Vidéo - YouTube',
    width: 1280,
    height: 720,
    muted: false
  })
  workerModule.__setBrowserFactoryForTesting(() => browser)

  const host = createBaseHost({ settings: { redirectOnNativeBackToTab: false } })
  const worker = await mountWorker(workerModule, { host })
  const controller = workerModule.__getActiveControllerForTesting()
  assert.ok(controller)

  await worker.emit('workspace.changed', {
    context: { workspaceId: WS_B, branch: 'main', displayName: 'project-b', terminals: [] }
  })
  browser.pipActivePages.delete('tab-yt')
  browser.nextLeaveReason.set('tab-yt', 'back_to_tab')
  await controller.pollPipHealth()

  assert.equal(host.callsOf('workspace.open').length, 0)
  assert.deepEqual(browser.focusCalls, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('redirects on leave_while_paused only when redirectOnPausedNativeExit is enabled', async () => {
  const browser = new FakeBrowserClient()
  browser.tabs = [
    {
      browserPageId: 'tab-yt',
      url: 'https://www.youtube.com/watch?v=paused',
      title: 'Vidéo en pause - YouTube',
      active: true,
      loaded: true,
      worktreeId: WS_A
    }
  ]
  browser.inspections.set('tab-yt', {
    found: true,
    isPlaying: false,
    isPip: false,
    title: 'Vidéo en pause - YouTube',
    width: 1280,
    height: 720,
    muted: false
  })
  workerModule.__setBrowserFactoryForTesting(() => browser)

  // Enabled (default): leave_while_paused redirects back to source workspace & tab.
  const hostEnabled = createBaseHost({
    settings: { redirectOnNativeBackToTab: true, redirectOnPausedNativeExit: true }
  })
  const workerEnabled = await mountWorker(workerModule, { host: hostEnabled })
  const ctrlEnabled = workerModule.__getActiveControllerForTesting()
  assert.ok(ctrlEnabled)

  await workerEnabled.command('togglePip')
  browser.pipActivePages.delete('tab-yt')
  browser.nextLeaveReason.set('tab-yt', 'leave_while_paused')
  await ctrlEnabled.pollPipHealth()
  assert.equal(hostEnabled.callsOf('workspace.open').length, 1)
  assert.deepEqual(browser.focusCalls, ['tab-yt'])
  assert.deepEqual(workerEnabled.refusals, [])
  await workerEnabled.deactivate()

  // Disabled: leave_while_paused clears PiP without redirecting.
  browser.focusCalls = []
  const hostDisabled = createBaseHost({
    settings: { redirectOnNativeBackToTab: true, redirectOnPausedNativeExit: false }
  })
  const workerDisabled = await mountWorker(workerModule, { host: hostDisabled })
  const ctrlDisabled = workerModule.__getActiveControllerForTesting()
  assert.ok(ctrlDisabled)

  await workerDisabled.command('togglePip')
  browser.pipActivePages.delete('tab-yt')
  browser.nextLeaveReason.set('tab-yt', 'leave_while_paused')
  await ctrlDisabled.pollPipHealth()
  assert.equal(hostDisabled.callsOf('workspace.open').length, 0)
  assert.deepEqual(browser.focusCalls, [])
  assert.deepEqual(workerDisabled.refusals, [])
  await workerDisabled.deactivate()
})
