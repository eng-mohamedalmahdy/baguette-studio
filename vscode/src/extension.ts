import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { BaguetteServer } from './baguetteServer';
import { ExtensionSettings, HostToWebviewMessage, WebviewToHostMessage } from './protocol';
import { SimulatorActions } from './simulatorActions';
import { SimulatorHider } from './simulatorHider';

const VALID_SETTING_KEYS = new Set(['shutdownOnClose', 'hideSimulatorApp']);
let controllerSeq = 0;

function readSettings(): ExtensionSettings {
  const cfg = vscode.workspace.getConfiguration('baguette');
  const rawPort = cfg.get<unknown>('port', 8421);
  const port =
    typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535
      ? rawPort
      : 8421;
  return {
    port,
    shutdownOnClose: cfg.get<boolean>('shutdownOnClose', true) === true,
    hideSimulatorApp: cfg.get<boolean>('hideSimulatorApp', true) === true,
  };
}

class SimulatorWebviewController {
  readonly id = `ctrl-${++controllerSeq}`;
  private readonly disposables: vscode.Disposable[] = [];
  private disposed = false;

  constructor(
    private readonly webview: vscode.Webview,
    private readonly extensionUri: vscode.Uri,
    private readonly server: BaguetteServer,
    private readonly actions: SimulatorActions,
    private readonly activePaneUdids: Map<string, string>,
  ) {
    this.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'media'),
        vscode.Uri.joinPath(this.extensionUri, 'dist'),
      ],
    };
    this.webview.html = this.buildHtml();

    this.disposables.push(
      this.webview.onDidReceiveMessage((msg: unknown) => {
        if (!msg || typeof msg !== 'object' || typeof (msg as { type?: unknown }).type !== 'string') return;
        void this.handleMessage(msg as WebviewToHostMessage);
      }),
    );
  }

  private paneKey(paneId: string): string {
    return `${this.id}:${paneId}`;
  }

  post(msg: HostToWebviewMessage): void {
    if (this.disposed) return;
    void this.webview.postMessage(msg);
  }

  /** Rebuilds HTML (updating CSP for port changes) and triggers fresh webview init. */
  reloadHtml(): void {
    if (this.disposed) return;
    this.clearOwnedPanes();
    void this.actions.stopRecordingsWithPrefix(`${this.id}:`);
    this.webview.html = this.buildHtml();
  }

  private clearOwnedPanes(): void {
    const prefix = `${this.id}:`;
    for (const key of [...this.activePaneUdids.keys()]) {
      if (key.startsWith(prefix)) this.activePaneUdids.delete(key);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearOwnedPanes();
    void this.actions.stopRecordingsWithPrefix(`${this.id}:`);
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }

  private async handleMessage(msg: WebviewToHostMessage): Promise<void> {
    switch (msg.type) {
      case 'ready': {
        const settings = readSettings();
        this.server.setPort(settings.port);
        const err = await this.server.ensureRunning();
        this.post({
          type: 'serverState',
          ready: err === null,
          port: this.server.port,
          error: err ?? undefined,
          settings,
        });
        return;
      }

      case 'listSimulators': {
        try {
          const simulators = await this.actions.listSimulators();
          this.post({ type: 'simulators', paneId: msg.paneId, simulators });
        } catch (err) {
          this.post({
            type: 'simulators',
            paneId: msg.paneId,
            simulators: [],
            error: `Could not list simulators: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }

      case 'probeDevice': {
        try {
          const probe = await this.actions.probeDevice(msg.udid);
          this.post({ type: 'deviceProbe', paneId: msg.paneId, probe });
        } catch {
          // best effort
        }
        return;
      }

      case 'boot': {
        try {
          await this.actions.boot(msg.udid);
          const simulators = await this.actions.listSimulators();
          this.post({ type: 'simulators', paneId: msg.paneId, simulators });
        } catch (err) {
          this.post({
            type: 'paneStatus',
            paneId: msg.paneId,
            text: `Boot failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }

      case 'shutdown': {
        try {
          await this.actions.stopRecording(this.paneKey(msg.paneId));
          this.post({ type: 'recordingState', paneId: msg.paneId, recording: false });
          await this.actions.shutdown(msg.udid);
        } catch {
          // ignore
        }
        if (msg.refreshAfter) {
          try {
            const simulators = await this.actions.listSimulators();
            this.post({ type: 'simulators', paneId: msg.paneId, simulators });
          } catch {
            // ignore
          }
        }
        return;
      }

      case 'rotateDevice': {
        try {
          await this.actions.rotateDevice(msg.udid, msg.value);
        } catch (err) {
          this.post({
            type: 'notice',
            paneId: msg.paneId,
            text: `Rotate failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }

      case 'setDark': {
        try {
          await this.actions.setDark(msg.udid, Boolean(msg.dark));
        } catch (err) {
          this.post({
            type: 'notice',
            paneId: msg.paneId,
            text: `Appearance failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }

      case 'hinge': {
        try {
          await this.actions.setHinge(msg.udid, msg.pose);
          this.post({ type: 'reconnectStream', paneId: msg.paneId, udid: msg.udid });
        } catch (err) {
          this.post({
            type: 'notice',
            paneId: msg.paneId,
            text: `Hinge failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }

      case 'shake': {
        try {
          await this.actions.shake(msg.udid);
        } catch (err) {
          this.post({
            type: 'notice',
            paneId: msg.paneId,
            text: `Shake failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }

      case 'faceId': {
        try {
          const text = await this.actions.faceId(msg.udid, msg.result);
          this.post({ type: 'notice', paneId: msg.paneId, text });
        } catch (err) {
          this.post({
            type: 'notice',
            paneId: msg.paneId,
            text: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      case 'saveScreenshot': {
        try {
          await this.actions.saveScreenshot(msg.simName, msg.pngBase64);
          this.post({ type: 'notice', paneId: msg.paneId, text: 'Saved screenshot to ~/Pictures/BaguetteStudio' });
        } catch (err) {
          this.post({
            type: 'notice',
            paneId: msg.paneId,
            text: `Screenshot failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }

      case 'toggleRecord': {
        const recKey = this.paneKey(msg.paneId);
        if (msg.start) {
          try {
            this.actions.startRecording(recKey, msg.udid, msg.simName, () => {
              this.post({ type: 'recordingState', paneId: msg.paneId, recording: false });
            });
            this.post({ type: 'recordingState', paneId: msg.paneId, recording: true });
            this.post({ type: 'notice', paneId: msg.paneId, text: 'Recording started…' });
          } catch (err) {
            this.post({ type: 'recordingState', paneId: msg.paneId, recording: false });
            this.post({
              type: 'notice',
              paneId: msg.paneId,
              text: `Record failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        } else {
          const saved = await this.actions.stopRecording(recKey);
          this.post({ type: 'recordingState', paneId: msg.paneId, recording: false });
          if (saved) {
            this.post({ type: 'notice', paneId: msg.paneId, text: 'Saved recording to ~/Movies/BaguetteStudio' });
          }
        }
        return;
      }

      case 'pickAndInstallFiles': {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: true,
          canSelectFiles: true,
          canSelectFolders: true, // Required on macOS to pick `.app` bundles
          openLabel: 'Install / Send to Simulator',
        });
        if (!picked || picked.length === 0) return;
        this.post({ type: 'notice', paneId: msg.paneId, text: `Copying ${picked.length} file(s)…` });
        const summary = await this.actions.handleFiles(
          msg.udid,
          picked.map((u) => ({ name: u.fsPath, path: u.fsPath })),
          true,
        );
        this.post({ type: 'notice', paneId: msg.paneId, text: summary });
        return;
      }

      case 'dropFiles': {
        if (!Array.isArray(msg.files) || msg.files.length === 0) return;
        this.post({ type: 'notice', paneId: msg.paneId, text: `Copying ${msg.files.length} file(s)…` });
        try {
          const summary = await this.actions.handleFiles(msg.udid, msg.files, false);
          this.post({ type: 'notice', paneId: msg.paneId, text: summary });
        } catch (err) {
          this.post({
            type: 'notice',
            paneId: msg.paneId,
            text: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      case 'paneSelected': {
        const key = this.paneKey(msg.paneId);
        if (typeof msg.udid === 'string' && msg.udid.length > 0) {
          this.activePaneUdids.set(key, msg.udid);
        } else {
          this.activePaneUdids.delete(key);
        }
        return;
      }

      case 'paneClosed': {
        const key = this.paneKey(msg.paneId);
        this.activePaneUdids.delete(key);
        await this.actions.stopRecording(key);
        const settings = readSettings();
        const stillUsedAnywhere =
          typeof msg.udid === 'string' &&
          [...this.activePaneUdids.values()].includes(msg.udid);
        if (settings.shutdownOnClose && msg.udid && !stillUsedAnywhere) {
          try {
            await this.actions.shutdown(msg.udid);
          } catch {
            // ignore
          }
        }
        return;
      }

      case 'updateSetting': {
        if (!VALID_SETTING_KEYS.has(msg.key) || typeof msg.value !== 'boolean') return;
        await vscode.workspace
          .getConfiguration('baguette')
          .update(msg.key, msg.value, vscode.ConfigurationTarget.Global);
        return;
      }
    }
  }

  private buildHtml(): string {
    const nonce = randomBytes(16).toString('base64');
    const styleUri = this.webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'styles.css'));
    const scriptUri = this.webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js'));
    const port = readSettings().port;

    const csp = [
      `default-src 'none'`,
      `style-src ${this.webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `img-src ${this.webview.cspSource} blob: data:`,
      `connect-src ws://127.0.0.1:${port} ws://localhost:${port}`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>iOS Simulator (Baguette)</title>
</head>
<body>
  <div id="top-bar">
    <button id="add-device-btn" class="primary-btn" title="Add another simulator pane">+ Add device</button>
    <span id="global-status">Starting baguette…</span>
  </div>
  <div id="panes-row"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

class SimulatorViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'baguette.simulatorView';
  private controller: SimulatorWebviewController | null = null;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly server: BaguetteServer,
    private readonly actions: SimulatorActions,
    private readonly activePaneUdids: Map<string, string>,
    private readonly onController: (ctrl: SimulatorWebviewController, active: boolean) => void,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.controller?.dispose();
    const ctrl = new SimulatorWebviewController(
      webviewView.webview,
      this.extensionUri,
      this.server,
      this.actions,
      this.activePaneUdids,
    );
    this.controller = ctrl;
    this.onController(ctrl, true);

    webviewView.onDidDispose(() => {
      this.onController(ctrl, false);
      ctrl.dispose();
      if (this.controller === ctrl) this.controller = null;
    });
  }
}

let activeServer: BaguetteServer | null = null;
let activeActions: SimulatorActions | null = null;
let activeHider: SimulatorHider | null = null;

export function activate(context: vscode.ExtensionContext): void {
  const settings = readSettings();
  const server = new BaguetteServer(context.extensionPath, settings.port);
  const actions = new SimulatorActions(server);
  const hider = new SimulatorHider(() => readSettings().hideSimulatorApp);
  const activePaneUdids = new Map<string, string>();

  activeServer = server;
  activeActions = actions;
  activeHider = hider;

  const controllers = new Set<SimulatorWebviewController>();
  const registerController = (ctrl: SimulatorWebviewController, active: boolean) => {
    if (active) controllers.add(ctrl);
    else controllers.delete(ctrl);
  };

  const viewProvider = new SimulatorViewProvider(
    context.extensionUri,
    server,
    actions,
    activePaneUdids,
    registerController,
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SimulatorViewProvider.viewType, viewProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),

    vscode.commands.registerCommand('baguette.openSimulatorPanel', () => {
      const panel = vscode.window.createWebviewPanel(
        'baguette.simulatorPanel',
        'iOS Simulator',
        vscode.ViewColumn.Beside,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [
            vscode.Uri.joinPath(context.extensionUri, 'media'),
            vscode.Uri.joinPath(context.extensionUri, 'dist'),
          ],
        },
      );
      const ctrl = new SimulatorWebviewController(
        panel.webview,
        context.extensionUri,
        server,
        actions,
        activePaneUdids,
      );
      registerController(ctrl, true);
      panel.onDidDispose(() => {
        registerController(ctrl, false);
        ctrl.dispose();
      });
    }),

    vscode.commands.registerCommand('baguette.refreshSimulators', () => {
      for (const ctrl of controllers) {
        ctrl.post({ type: 'refreshAll' });
      }
    }),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('baguette')) return;
      const updated = readSettings();
      const portChanged = updated.port !== server.port;
      if (portChanged) {
        server.setPort(updated.port);
        for (const ctrl of controllers) {
          ctrl.reloadHtml();
        }
      } else {
        for (const ctrl of controllers) {
          ctrl.post({ type: 'settingsUpdated', settings: updated });
        }
      }
    }),

    vscode.debug.onDidStartDebugSession(() => hider.hideSoon()),
    vscode.tasks.onDidStartTask(() => hider.hideSoon()),

    {
      dispose: () => {
        hider.dispose();
        void actions.stopAllRecordings();
        server.stop();
      },
    },
  );
}

export async function deactivate(): Promise<void> {
  activeHider?.dispose();
  if (activeActions) {
    await activeActions.stopAllRecordings();
  }
  activeServer?.stop();
}
