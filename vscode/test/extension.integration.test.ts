import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { BaguetteServer } from '../src/baguetteServer';
import { HostToWebviewMessage } from '../src/protocol';
import { SimulatorActions } from '../src/simulatorActions';

const VSCODE_ROOT = resolve(__dirname, '..', '..');

interface MockWebview {
  options: unknown;
  html: string;
  cspSource: string;
  asWebviewUri: (uri: { fsPath: string }) => { toString: () => string };
  postMessage: (msg: HostToWebviewMessage) => Promise<boolean>;
  onDidReceiveMessage: (cb: (msg: unknown) => void) => { dispose: () => void };
  _emit: (msg: unknown) => void;
  _messages: HostToWebviewMessage[];
}

function createMockWebview(): MockWebview {
  const listeners: Array<(msg: unknown) => void> = [];
  const messages: HostToWebviewMessage[] = [];
  return {
    options: {},
    html: '',
    cspSource: 'vscode-webview://test',
    asWebviewUri: (uri) => ({ toString: () => `vscode-webview://test${uri.fsPath}` }),
    postMessage: async (msg) => {
      messages.push(msg);
      return true;
    },
    onDidReceiveMessage: (cb) => {
      listeners.push(cb);
      return {
        dispose: () => {
          const i = listeners.indexOf(cb);
          if (i >= 0) listeners.splice(i, 1);
        },
      };
    },
    _emit: (msg) => {
      for (const l of [...listeners]) l(msg);
    },
    _messages: messages,
  };
}

async function waitForMessage(
  messages: HostToWebviewMessage[],
  predicate: (m: HostToWebviewMessage) => boolean,
  timeoutMs = 10_000,
): Promise<HostToWebviewMessage> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for message. Received: ${JSON.stringify(messages)}`);
}

test('BaguetteServer extracts bundled binary, spawns on custom port, and stops cleanly', async () => {
  const server = new BaguetteServer(VSCODE_ROOT, 18429);
  try {
    const bin = server.findBinary();
    assert.ok(bin, 'Expected bundled baguette binary to be found/extracted');
    const err = await server.ensureRunning();
    assert.equal(err, null, `Expected baguette serve to start cleanly, got: ${err}`);
    assert.equal(await server.isUp(), true);

    const actions = new SimulatorActions(server);
    const sims = await actions.listSimulators();
    assert.ok(Array.isArray(sims), 'listSimulators should return an array');
    assert.ok(sims.length > 0, 'Expected at least one iOS simulator on this Mac');
  } finally {
    server.stop();
  }
});

test('SimulatorActions enforces strict UDID, enum, PNG, and untrusted dropFiles validation', async () => {
  const server = new BaguetteServer(VSCODE_ROOT, 8421);
  const actions = new SimulatorActions(server);

  await assert.rejects(() => actions.boot('--flag'), /Invalid simulator UDID/);
  await assert.rejects(() => actions.boot('not-a-uuid'), /Invalid simulator UDID/);
  await assert.rejects(
    () => actions.rotateDevice('11111111-1111-1111-1111-111111111111', 'upside' as never),
    /Invalid orientation/,
  );
  await assert.rejects(
    () => actions.setHinge('11111111-1111-1111-1111-111111111111', 'broken' as never),
    /Invalid hinge pose/,
  );
  await assert.rejects(
    () => actions.faceId('11111111-1111-1111-1111-111111111111', 'evil' as never),
    /Invalid Face ID result/,
  );
  await assert.rejects(
    () => actions.saveScreenshot('iPhone', Buffer.from('not a png').toString('base64')),
    /not a valid PNG/,
  );

  // Untrusted dropFiles must ignore `path` and reject when `base64` is missing
  const dropSummary = await actions.handleFiles(
    '11111111-1111-1111-1111-111111111111',
    [{ name: 'secret.txt', path: '/etc/hosts' }],
    false,
  );
  assert.match(dropSummary, /use Install \/ Send File button/);
});

test('Compiled dist/extension.js activates, serves valid CSP HTML, lists real simulators, and handles port change', async () => {
  const configValues: Record<string, unknown> = {
    port: 8421,
    shutdownOnClose: true,
    hideSimulatorApp: true,
  };
  const configListeners: Array<(e: { affectsConfiguration: (s: string) => boolean }) => void> = [];
  const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
  let registeredProvider: { resolveWebviewView: (v: unknown) => void } | null = null;
  let updatedSettingCalls: Array<{ key: string; value: unknown }> = [];

  const mockVscode = {
    Uri: {
      file: (fsPath: string) => ({ fsPath }),
      joinPath: (base: { fsPath: string }, ...parts: string[]) => ({
        fsPath: resolve(base.fsPath, ...parts),
      }),
    },
    ViewColumn: { Beside: 2 },
    ConfigurationTarget: { Global: 1 },
    workspace: {
      getConfiguration: () => ({
        get: <T>(key: string, def: T): T => (key in configValues ? (configValues[key] as T) : def),
        update: async (key: string, value: unknown) => {
          updatedSettingCalls.push({ key, value });
          configValues[key] = value;
        },
      }),
      onDidChangeConfiguration: (cb: (e: { affectsConfiguration: (s: string) => boolean }) => void) => {
        configListeners.push(cb);
        return { dispose: () => {} };
      },
    },
    window: {
      registerWebviewViewProvider: (_id: string, provider: { resolveWebviewView: (v: unknown) => void }) => {
        registeredProvider = provider;
        return { dispose: () => {} };
      },
      createWebviewPanel: () => ({
        webview: createMockWebview(),
        onDidDispose: () => ({ dispose: () => {} }),
      }),
      showOpenDialog: async () => undefined,
    },
    commands: {
      registerCommand: (id: string, fn: (...args: unknown[]) => unknown) => {
        registeredCommands.set(id, fn);
        return { dispose: () => {} };
      },
    },
    debug: { onDidStartDebugSession: () => ({ dispose: () => {} }) },
    tasks: { onDidStartTask: () => ({ dispose: () => {} }) },
  };

  // Intercept `require('vscode')` so we can load the real bundled `dist/extension.js`
  type NodeLoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;
  const mod = Module as unknown as { _load: NodeLoadFn };
  const origLoad = mod._load;
  mod._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'vscode') return mockVscode;
    return origLoad.call(this, request, parent, isMain);
  };

  const extPath = resolve(VSCODE_ROOT, 'dist', 'extension.js');
  delete require.cache[extPath];
  const ext = require(extPath) as {
    activate: (ctx: unknown) => void;
    deactivate: () => Promise<void>;
  };

  try {
    const subscriptions: Array<{ dispose: () => void }> = [];
    ext.activate({
      extensionPath: VSCODE_ROOT,
      extensionUri: { fsPath: VSCODE_ROOT },
      subscriptions,
    });

    assert.ok(registeredProvider, 'WebviewViewProvider should be registered');
    assert.ok(registeredCommands.has('baguette.openSimulatorPanel'));
    assert.ok(registeredCommands.has('baguette.refreshSimulators'));

    const webview = createMockWebview();
    let disposeCb: (() => void) | undefined;
    (registeredProvider as { resolveWebviewView: (v: unknown) => void }).resolveWebviewView({
      webview,
      onDidDispose: (cb: () => void) => {
        disposeCb = cb;
      },
    });

    // Verify CSP + nonce + script URI
    assert.match(webview.html, /Content-Security-Policy/);
    assert.match(webview.html, /connect-src ws:\/\/127\.0\.0\.1:8421 ws:\/\/localhost:8421/);
    assert.match(webview.html, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
    assert.match(webview.html, /dist\/webview\.js/);

    // Drive real ready + listSimulators roundtrip
    webview._emit({ type: 'ready' });
    const readyMsg = (await waitForMessage(
      webview._messages,
      (m) => m.type === 'serverState',
    )) as Extract<HostToWebviewMessage, { type: 'serverState' }>;
    assert.equal(readyMsg.ready, true, `Expected server ready, got error: ${readyMsg.error}`);
    assert.equal(readyMsg.port, 8421);

    webview._emit({ type: 'listSimulators', paneId: 'pane-1' });
    const simsMsg = (await waitForMessage(
      webview._messages,
      (m) => m.type === 'simulators' && m.paneId === 'pane-1',
    )) as Extract<HostToWebviewMessage, { type: 'simulators' }>;
    assert.equal(simsMsg.error, undefined);
    assert.ok(simsMsg.simulators.length > 0, 'Expected real simulators from baguette');

    // Invalid updateSetting must be ignored
    webview._emit({ type: 'updateSetting', key: 'port', value: 9999 });
    webview._emit({ type: 'updateSetting', key: 'shutdownOnClose', value: 'yes' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(updatedSettingCalls.length, 0);

    // Valid updateSetting must persist
    webview._emit({ type: 'updateSetting', key: 'shutdownOnClose', value: false });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(updatedSettingCalls, [{ key: 'shutdownOnClose', value: false }]);

    // Changing port reloads webview HTML with updated CSP
    configValues.port = 18430;
    for (const l of configListeners) l({ affectsConfiguration: (s) => s === 'baguette' });
    assert.match(webview.html, /connect-src ws:\/\/127\.0\.0\.1:18430 ws:\/\/localhost:18430/);

    if (disposeCb) disposeCb();
  } finally {
    await ext.deactivate();
    mod._load = origLoad;
  }
});
