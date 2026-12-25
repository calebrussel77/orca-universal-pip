import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { OrcaCliBrowserClient } from './cli-browser.ts'
import { PipController } from './pip-controller.ts'
import type { OrcaBrowserClient } from './types.ts'

let activeController: PipController | null = null
let disposables: Disposable[] = []
let browserFactory: ((log: (message: string) => void) => OrcaBrowserClient) | null = null

export function __setBrowserFactoryForTesting(
  factory: ((log: (message: string) => void) => OrcaBrowserClient) | null
): void {
  browserFactory = factory
}

export function __getActiveControllerForTesting(): PipController | null {
  return activeController
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const browser = browserFactory
    ? browserFactory((msg) => orca.log(msg))
    : new OrcaCliBrowserClient((msg) => orca.log(msg))

  const controller = new PipController(orca, browser, {
    watchIntervalMs: browserFactory ? 0 : 3000,
    tabWatchIntervalMs: browserFactory ? 0 : 1500
  })
  activeController = controller

  disposables = [
    orca.events.on('workspace.changed', async ({ context }) => {
      await controller.handleWorkspaceChanged(context)
    }),
    orca.settings.onDidChange(async () => {
      await controller.reloadSettings()
    }),
    orca.commands.register('togglePip', async () => controller.togglePip()),
    orca.commands.register('returnToVideo', async () => controller.returnToVideo()),
    orca.commands.register('togglePlayPause', async () => controller.togglePlayPause()),
    orca.commands.register('closePip', async () => controller.closePip()),
    orca.commands.register('toggleAutoPip', async () => controller.toggleAutoPip()),
    orca.commands.register('toggleAutoPipOnTabSwitch', async () =>
      controller.toggleAutoPipOnTabSwitch()
    )
  ]

  await controller.init()
}

export async function deactivate(): Promise<void> {
  for (const d of disposables) {
    d.dispose()
  }
  disposables = []
  activeController?.dispose()
  activeController = null
}
