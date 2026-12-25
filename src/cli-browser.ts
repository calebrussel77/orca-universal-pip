import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  PIP_TRIGGER_BUTTON_ID,
  buildCheckPipActiveScript,
  buildExitPipScript,
  buildInjectPipTriggerScript,
  buildInspectVideoScript,
  buildReadPipResultScript,
  buildTogglePlayPauseScript
} from './browser-scripts.ts'
import type {
  BrowserTab,
  EnterPipResult,
  OrcaBrowserClient,
  PipStatusCheck,
  VideoInspection
} from './types.ts'

const execFileAsync = promisify(execFile)

const CLI_TIMEOUT_MS = 8000
const CLICK_TIMEOUT_MS = 12000
const MAX_BUFFER_BYTES = 8 * 1024 * 1024

interface OrcaCliEnvelope<T> {
  ok: boolean
  result?: T
  error?: { code?: string; message?: string }
}

interface RawTabItem {
  browserPageId?: string
  url?: string
  title?: string
  active?: boolean
  loaded?: boolean
  worktreeId?: string
}

function resolveOrcaExecutable(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) return fromEnv

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
    if (localAppData) {
      const standardPath = join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
      if (existsSync(standardPath)) {
        return standardPath
      }
    }
  }

  return 'orca'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class OrcaCliBrowserClient implements OrcaBrowserClient {
  private readonly executable: string
  private readonly log: (message: string) => void

  constructor(log: (message: string) => void, executable?: string) {
    this.log = log
    this.executable = executable ?? resolveOrcaExecutable()
  }

  private async runJson<T>(args: string[], timeoutMs = CLI_TIMEOUT_MS): Promise<T | null> {
    try {
      const { stdout } = await execFileAsync(this.executable, args, {
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true
      })
      const parsed = JSON.parse(stdout) as OrcaCliEnvelope<T>
      if (!parsed.ok || parsed.result === undefined) {
        return null
      }
      return parsed.result
    } catch (error) {
      const errObj = error as { message?: string; stdout?: string; stderr?: string }
      const detail = errObj.stderr?.trim() || errObj.stdout?.trim() || errObj.message || String(error)
      this.log(`CLI call failed (${args.slice(0, 2).join(' ')}): ${detail.slice(0, 300)}`)
      return null
    }
  }

  private async evalJson<T>(pageId: string, expression: string): Promise<T | null> {
    const res = await this.runJson<{ result?: unknown }>([
      'eval',
      '--page',
      pageId,
      '--expression',
      expression,
      '--json'
    ])
    if (!res || typeof res.result !== 'string') return null
    try {
      return JSON.parse(res.result) as T
    } catch {
      return null
    }
  }

  async listLoadedTabs(): Promise<BrowserTab[]> {
    const res = await this.runJson<{ tabs?: RawTabItem[] }>([
      'tab',
      'list',
      '--worktree',
      'all',
      '--json'
    ])
    if (!res?.tabs) return []
    return res.tabs
      .filter(
        (tab): tab is Required<Pick<RawTabItem, 'browserPageId' | 'worktreeId'>> & RawTabItem =>
          Boolean(tab.browserPageId && tab.worktreeId && tab.loaded === true)
      )
      .map((tab) => ({
        browserPageId: tab.browserPageId,
        url: tab.url ?? '',
        title: tab.title ?? '',
        active: Boolean(tab.active),
        loaded: true,
        worktreeId: tab.worktreeId
      }))
  }

  async inspectTab(pageId: string, minWidth: number): Promise<VideoInspection | null> {
    return this.evalJson<VideoInspection>(pageId, buildInspectVideoScript(minWidth))
  }

  async enterPip(
    pageId: string,
    minWidth: number,
    onlyPlaying: boolean
  ): Promise<EnterPipResult> {
    const injected = await this.runJson<{ result?: unknown }>([
      'eval',
      '--page',
      pageId,
      '--expression',
      buildInjectPipTriggerScript(minWidth, onlyPlaying),
      '--json'
    ])
    if (!injected) {
      return { ok: false, error: 'inject_failed' }
    }

    let clicked: Record<string, unknown> | null = null
    for (let attempt = 0; attempt < 2; attempt++) {
      clicked = await this.runJson<Record<string, unknown>>(
        ['click', '--page', pageId, '--selector', `#${PIP_TRIGGER_BUTTON_ID}`, '--json'],
        CLICK_TIMEOUT_MS
      )
      if (clicked) break
      await sleep(300)
      await this.runJson<{ result?: unknown }>([
        'eval',
        '--page',
        pageId,
        '--expression',
        buildInjectPipTriggerScript(minWidth, onlyPlaying),
        '--json'
      ])
    }
    if (!clicked) {
      return { ok: false, error: 'click_failed' }
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      const result = await this.evalJson<EnterPipResult>(pageId, buildReadPipResultScript())
      if (result && result.error !== 'pending') {
        return result
      }
      await sleep(120)
    }

    const fallback = await this.checkPipActive(pageId)
    return { ok: Boolean(fallback?.active), error: fallback?.active ? undefined : 'timeout' }
  }

  async checkPipActive(pageId: string): Promise<PipStatusCheck | null> {
    return this.evalJson<PipStatusCheck>(pageId, buildCheckPipActiveScript())
  }

  async togglePlayPause(pageId: string): Promise<{ ok: boolean; paused: boolean | null }> {
    const res = await this.evalJson<{ ok?: boolean; paused?: boolean | null }>(
      pageId,
      buildTogglePlayPauseScript()
    )
    return {
      ok: Boolean(res?.ok),
      paused: typeof res?.paused === 'boolean' ? res.paused : null
    }
  }

  async exitPip(pageId: string): Promise<boolean> {
    const res = await this.evalJson<{ exited?: boolean }>(pageId, buildExitPipScript())
    return Boolean(res?.exited)
  }

  async focusTab(pageId: string): Promise<boolean> {
    const res = await this.runJson<Record<string, unknown>>([
      'tab',
      'switch',
      '--page',
      pageId,
      '--focus',
      '--json'
    ])
    return res !== null
  }
}
