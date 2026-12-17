import { edgeFor, ScreenEdge, toImageCoords } from '../coordinates';
import {
  ExtensionSettings,
  FaceIdResult,
  HingePose,
  HostToWebviewMessage,
  OrientationValue,
  SimulatorInfo,
  WebviewToHostMessage,
} from '../protocol';

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewToHostMessage): void;
};

const vscode = acquireVsCodeApi();
const topStatus = document.getElementById('global-status') as HTMLElement;
const addDeviceBtn = document.getElementById('add-device-btn') as HTMLButtonElement;
const panesRow = document.getElementById('panes-row') as HTMLElement;

const ORIENTATIONS: OrientationValue[] = [
  'portrait',
  'landscape-left',
  'portrait-upside-down',
  'landscape-right',
];
const SPECIAL_KEYS = new Set([
  'Backspace',
  'Enter',
  'Tab',
  'Escape',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
]);
const MAX_INLINE_DROP_BYTES = 100 * 1024 * 1024;

let serverReady = false;
let serverPort = 8421;
let settings: ExtensionSettings = { port: 8421, shutdownOnClose: true, hideSimulatorApp: true };
let paneSeq = 0;

const panes: DevicePane[] = [];

function closeAllMenus(): void {
  for (const menu of document.querySelectorAll('.tb-menu.open')) {
    menu.classList.remove('open');
  }
}
document.addEventListener('click', closeAllMenus);

function makeBtn(label: string, title: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.className = 'tb-btn';
  btn.type = 'button';
  btn.textContent = label;
  btn.title = title;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function makeSep(): HTMLSpanElement {
  const sep = document.createElement('span');
  sep.className = 'tb-sep';
  return sep;
}

function makeDropdown(
  label: string,
  title: string,
  items: Array<{ label: string; onClick: () => void }>,
): { wrap: HTMLDivElement; trigger: HTMLButtonElement } {
  const wrap = document.createElement('div');
  wrap.className = 'tb-dropdown';
  const trigger = document.createElement('button');
  trigger.className = 'tb-btn';
  trigger.type = 'button';
  trigger.textContent = label;
  trigger.title = title;

  const menu = document.createElement('div');
  menu.className = 'tb-menu';
  for (const item of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = item.label;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAllMenus();
      item.onClick();
    });
    menu.appendChild(b);
  }

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = menu.classList.contains('open');
    closeAllMenus();
    if (!wasOpen) menu.classList.add('open');
  });

  wrap.appendChild(trigger);
  wrap.appendChild(menu);
  return { wrap, trigger };
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : '');
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read file'));
    reader.readAsDataURL(file);
  });
}

class DevicePane {
  readonly id = `pane-${++paneSeq}`;
  readonly el: HTMLDivElement;

  simulators: SimulatorInfo[] = [];
  selectedUdid: string | null = null;
  ws: WebSocket | null = null;
  wsClosed = false;
  bitmap: ImageBitmap | null = null;
  statusText = 'No device selected';
  viewRotation = 0;
  orientationIdx = 0;
  foldable = false;
  dark = false;
  recording = false;

  private dragging = false;
  private activeEdge: ScreenEdge | undefined;
  private noticeTimer: number | null = null;
  private lastMoveSent = 0;
  private decoding = false;
  private pendingBlob: Blob | null = null;

  private select!: HTMLSelectElement;
  private btnRefresh!: HTMLButtonElement;
  private btnBoot!: HTMLButtonElement;
  private btnShutdown!: HTMLButtonElement;
  private btnRotateDevice!: HTMLButtonElement;
  private btnRotateView!: HTMLButtonElement;
  private btnDark!: HTMLButtonElement;
  private hingeDropdown!: { wrap: HTMLDivElement; trigger: HTMLButtonElement };
  private btnScreenshot!: HTMLButtonElement;
  private btnRecord!: HTMLButtonElement;
  private btnInstall!: HTMLButtonElement;
  private btnShutdownOnClose!: HTMLButtonElement;
  private btnHideSim!: HTMLButtonElement;
  private btnHome!: HTMLButtonElement;
  private btnBackLtr!: HTMLButtonElement;
  private btnBackRtl!: HTMLButtonElement;
  private btnSwitcher!: HTMLButtonElement;
  private btnNotif!: HTMLButtonElement;
  private btnKeyboard!: HTMLButtonElement;
  private btnLock!: HTMLButtonElement;
  private btnVolUp!: HTMLButtonElement;
  private btnVolDown!: HTMLButtonElement;
  private btnAction!: HTMLButtonElement;
  private btnShake!: HTMLButtonElement;
  private faceIdDropdown!: { wrap: HTMLDivElement; trigger: HTMLButtonElement };

  private canvasWrap!: HTMLDivElement;
  private canvas!: HTMLCanvasElement;
  private ctx!: CanvasRenderingContext2D;
  private noticeEl!: HTMLDivElement;
  private resizeObserver!: ResizeObserver;

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'device-pane';
    this.buildDom();
    this.updateButtons();
  }

  private buildDom(): void {
    const header = document.createElement('div');
    header.className = 'pane-header';
    this.select = document.createElement('select');
    this.select.className = 'device-select';
    this.select.addEventListener('change', () => {
      this.selectedUdid = this.select.value || null;
      this.connectSelected();
    });
    const closeBtn = makeBtn('✕', 'Close this device view', () => removePane(this));
    header.appendChild(this.select);
    header.appendChild(closeBtn);

    const row1 = document.createElement('div');
    row1.className = 'toolbar-row';
    this.btnRefresh = makeBtn('↻', 'Refresh devices', () => this.refresh());
    this.btnBoot = makeBtn('▶', 'Boot selected simulator', () => this.bootSelected());
    this.btnShutdown = makeBtn('■', 'Shut down selected simulator', () => this.shutdownSelected());
    this.btnRotateDevice = makeBtn('⟳', 'Rotate device 90° (simulator orientation)', () => this.rotateDevice());
    this.btnRotateView = makeBtn('⤾', 'Rotate view 90° (this window only)', () => this.rotateView());
    this.btnDark = makeBtn('◐', 'Dark mode', () => this.toggleDark());
    this.hingeDropdown = makeDropdown('◫', 'iPhone Duo Hinge', [
      { label: 'Close hinge (0°)', onClick: () => this.hinge('closed') },
      { label: 'Open hinge (130°)', onClick: () => this.hinge('open') },
      { label: 'Flat (180°)', onClick: () => this.hinge('flat') },
    ]);
    this.hingeDropdown.wrap.classList.add('hidden');
    this.btnScreenshot = makeBtn('📷', 'Screenshot (as shown) to ~/Pictures/BaguetteStudio', () => this.screenshot());
    this.btnRecord = makeBtn('●', 'Record screen to ~/Movies/BaguetteStudio', () => this.toggleRecord());
    this.btnInstall = makeBtn('📂', 'Install .app/.ipa or send file to simulator', () => this.pickFiles());
    this.btnShutdownOnClose = makeBtn('⏻', 'Shut down simulator when closing this view', () => {
      vscode.postMessage({ type: 'updateSetting', key: 'shutdownOnClose', value: !settings.shutdownOnClose });
    });
    this.btnHideSim = makeBtn('👁', 'Hide Simulator.app when a debug/task run launches it', () => {
      vscode.postMessage({ type: 'updateSetting', key: 'hideSimulatorApp', value: !settings.hideSimulatorApp });
    });

    row1.append(
      this.btnRefresh,
      this.btnBoot,
      this.btnShutdown,
      makeSep(),
      this.btnRotateDevice,
      this.btnRotateView,
      this.btnDark,
      this.hingeDropdown.wrap,
      makeSep(),
      this.btnScreenshot,
      this.btnRecord,
      this.btnInstall,
      makeSep(),
      this.btnShutdownOnClose,
      this.btnHideSim,
    );

    const row2 = document.createElement('div');
    row2.className = 'toolbar-row';
    this.btnHome = makeBtn('⌂', 'Home', () => this.sendButton('swipe-to-home'));
    this.btnBackLtr = makeBtn('←', 'Back gesture (LTR: swipe from left edge)', () => this.backGesture(false));
    this.btnBackRtl = makeBtn('→', 'Back gesture (RTL: swipe from right edge)', () => this.backGesture(true));
    this.btnSwitcher = makeBtn('▭', 'App switcher', () => this.sendButton('swipe-to-app-switcher'));
    this.btnNotif = makeBtn('🔔', 'Notification center (swipe down from top)', () => this.notificationGesture());
    this.btnKeyboard = makeBtn('⌨', 'Toggle software keyboard', () => this.sendButton('software-keyboard'));
    this.btnLock = makeBtn('🔒', 'Lock', () => this.sendButton('lock'));
    this.btnVolUp = makeBtn('🔊', 'Volume up', () => this.sendButton('volume-up'));
    this.btnVolDown = makeBtn('🔉', 'Volume down', () => this.sendButton('volume-down'));
    this.btnAction = makeBtn('⚡', 'Action button', () => this.sendButton('action'));
    this.btnShake = makeBtn('〰', 'Shake', () => this.shake());
    this.faceIdDropdown = makeDropdown('☺', 'Face ID', [
      { label: 'Matching face', onClick: () => this.faceId('match') },
      { label: 'Non-matching face', onClick: () => this.faceId('nomatch') },
    ]);

    row2.append(
      this.btnHome,
      this.btnBackLtr,
      this.btnBackRtl,
      this.btnSwitcher,
      this.btnNotif,
      this.btnKeyboard,
      makeSep(),
      this.btnLock,
      this.btnVolUp,
      this.btnVolDown,
      this.btnAction,
      this.btnShake,
      this.faceIdDropdown.wrap,
    );

    this.canvasWrap = document.createElement('div');
    this.canvasWrap.className = 'canvas-wrap';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'screen-canvas';
    this.canvas.tabIndex = 0;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas context unavailable');
    this.ctx = ctx;

    const dropOverlay = document.createElement('div');
    dropOverlay.className = 'drop-overlay';
    dropOverlay.textContent = 'Drop media or files (use 📂 for .app bundles)';

    this.noticeEl = document.createElement('div');
    this.noticeEl.className = 'notice-toast';

    this.canvasWrap.append(this.canvas, dropOverlay, this.noticeEl);
    this.el.append(header, row1, row2, this.canvasWrap);

    this.bindCanvasEvents();
    this.resizeObserver = new ResizeObserver(() => this.render());
    this.resizeObserver.observe(this.canvasWrap);
  }

  private bindCanvasEvents(): void {
    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      this.canvas.focus();
      const p = this.mapPointer(e, false);
      if (!p || !this.bitmap) return;
      this.dragging = true;
      this.canvas.setPointerCapture(e.pointerId);
      this.activeEdge = edgeFor(p.x, p.y, this.bitmap.width, this.bitmap.height);
      this.sendTouch('touch1-down', p, false);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const p = this.mapPointer(e, true);
      if (!p) return;
      this.sendTouch('touch1-move', p, true);
    });

    const endDrag = (e: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      const p = this.mapPointer(e, true);
      if (p) this.sendTouch('touch1-up', p, false);
      this.activeEdge = undefined;
    };
    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const dy = -e.deltaY * 0.5;
        this.sendWs({ type: 'scroll', deltaX: 0, deltaY: dy }, true);
      },
      { passive: false },
    );

    this.canvas.addEventListener('keydown', (e) => {
      if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (SPECIAL_KEYS.has(e.key)) {
        e.preventDefault();
        this.sendWs({ type: 'key', code: e.key }, false);
      } else if (e.key.length === 1) {
        e.preventDefault();
        this.sendWs({ type: 'type', text: e.key }, false);
      }
    });

    this.canvasWrap.addEventListener('dragover', (e) => {
      e.preventDefault();
      this.canvasWrap.classList.add('drop-hover');
    });
    this.canvasWrap.addEventListener('dragleave', (e) => {
      if (!this.canvasWrap.contains(e.relatedTarget as Node | null)) {
        this.canvasWrap.classList.remove('drop-hover');
      }
    });
    this.canvasWrap.addEventListener('drop', async (e) => {
      e.preventDefault();
      this.canvasWrap.classList.remove('drop-hover');
      if (!this.isStreaming() || !this.selectedUdid) {
        this.showNotice('Boot the simulator first');
        return;
      }
      const dropped = Array.from(e.dataTransfer?.files ?? []);
      if (dropped.length === 0) return;

      const payload: Array<{ name: string; base64?: string }> = [];
      for (const f of dropped) {
        if (f.size > MAX_INLINE_DROP_BYTES) {
          this.showNotice(`${f.name}: too large for drop — use 📂 Install / Send File`);
          return;
        }
        try {
          const base64 = await readFileAsBase64(f);
          payload.push({ name: f.name, base64 });
        } catch {
          this.showNotice(`${f.name}: use 📂 Install / Send File for .app bundles or folders`);
          return;
        }
      }
      vscode.postMessage({ type: 'dropFiles', paneId: this.id, udid: this.selectedUdid, files: payload });
    });
  }

  selectedSim(): SimulatorInfo | null {
    return this.simulators.find((s) => s.udid === this.selectedUdid) ?? null;
  }

  isStreaming(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  updateButtons(): void {
    const sim = this.selectedSim();
    const streaming = this.ws !== null;
    this.btnBoot.disabled = !sim || sim.booted;
    this.btnShutdown.disabled = !sim || !sim.booted;

    const streamBtns = [
      this.btnRotateDevice,
      this.btnRotateView,
      this.btnDark,
      this.hingeDropdown.trigger,
      this.btnScreenshot,
      this.btnRecord,
      this.btnInstall,
      this.btnHome,
      this.btnBackLtr,
      this.btnBackRtl,
      this.btnSwitcher,
      this.btnNotif,
      this.btnKeyboard,
      this.btnLock,
      this.btnVolUp,
      this.btnVolDown,
      this.btnAction,
      this.btnShake,
      this.faceIdDropdown.trigger,
    ];
    for (const b of streamBtns) b.disabled = !streaming;

    this.hingeDropdown.wrap.classList.toggle('hidden', !this.foldable);
    this.btnDark.classList.toggle('active', this.dark);
    this.btnRecord.classList.toggle('recording', this.recording);
    this.btnShutdownOnClose.classList.toggle('active', settings.shutdownOnClose);
    this.btnHideSim.classList.toggle('active', settings.hideSimulatorApp);
  }

  refresh(): void {
    if (!serverReady) {
      this.setStatus('Server not ready');
      return;
    }
    vscode.postMessage({ type: 'listSimulators', paneId: this.id });
  }

  applySimulators(list: SimulatorInfo[], error?: string): void {
    if (error) {
      this.setStatus(error);
      return;
    }
    const prev = this.selectedUdid;
    this.simulators = list;
    this.select.innerHTML = '';
    for (const sim of list) {
      const opt = document.createElement('option');
      opt.value = sim.udid;
      opt.textContent = `${sim.name} (${sim.runtime}) - ${sim.state}`;
      this.select.appendChild(opt);
    }

    const taken = new Set(panes.filter((p) => p !== this).map((p) => p.selectedUdid).filter(Boolean));
    const pick =
      list.find((s) => s.udid === prev) ??
      list.find((s) => s.booted && !taken.has(s.udid)) ??
      list.find((s) => s.booted) ??
      list[0] ??
      null;

    this.selectedUdid = pick ? pick.udid : null;
    if (this.selectedUdid) this.select.value = this.selectedUdid;
    this.connectSelected();
  }

  connectSelected(): void {
    this.closeStream();
    if (this.recording) {
      vscode.postMessage({
        type: 'toggleRecord',
        paneId: this.id,
        udid: this.selectedUdid ?? '',
        simName: this.selectedSim()?.name ?? 'device',
        start: false,
      });
    }
    vscode.postMessage({ type: 'paneSelected', paneId: this.id, udid: this.selectedUdid ?? undefined });

    const sim = this.selectedSim();
    if (!sim) {
      this.setStatus('No simulators found');
      this.updateButtons();
      return;
    }
    if (!sim.booted) {
      this.setStatus(`${sim.name} is ${sim.state}. Press Boot.`);
      this.updateButtons();
      return;
    }
    this.foldable = false;
    this.dark = false;
    this.orientationIdx = 0;
    vscode.postMessage({ type: 'probeDevice', paneId: this.id, udid: sim.udid });
    this.setStatus('Connecting…');
    this.startStream();
  }

  startStream(): void {
    const sim = this.selectedSim();
    if (!sim || !sim.booted) return;
    this.closeStream();

    this.wsClosed = false;
    const url = `ws://127.0.0.1:${serverPort}/simulators/${sim.udid}/stream?format=mjpeg`;
    const ws = new WebSocket(url);
    ws.binaryType = 'blob';
    this.ws = ws;
    this.updateButtons();
    this.canvas.focus();

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.setStatus('Waiting for first frame…');
      this.updateButtons();
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      if (typeof event.data === 'string') {
        if (event.data.includes('"ok":false')) {
          this.showNotice(`Baguette: ${event.data}`);
        }
        return;
      }
      if (event.data instanceof Blob) {
        this.enqueueFrame(ws, event.data);
      }
    };

    ws.onerror = () => {
      if (this.ws !== ws || this.wsClosed) return;
      this.setStatus('Stream error');
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.updateButtons();
      if (!this.wsClosed) {
        this.setStatus(`Stream closed (${ev.code}) ${ev.reason || ''}`.trim());
      }
    };
  }

  /** Latest-frame-wins decoder to prevent concurrent out-of-order frame decoding under load. */
  private enqueueFrame(ws: WebSocket, blob: Blob): void {
    this.pendingBlob = blob;
    if (this.decoding) return;
    void this.drainFrames(ws);
  }

  private async drainFrames(ws: WebSocket): Promise<void> {
    this.decoding = true;
    try {
      while (this.pendingBlob && this.ws === ws) {
        const next = this.pendingBlob;
        this.pendingBlob = null;
        try {
          const bmp = await createImageBitmap(next);
          if (this.ws !== ws) {
            bmp.close();
            return;
          }
          if (this.bitmap) this.bitmap.close();
          this.bitmap = bmp;
          this.render();
        } catch {
          // ignore corrupt frame
        }
      }
    } finally {
      this.decoding = false;
    }
  }

  closeStream(): void {
    this.wsClosed = true;
    this.pendingBlob = null;
    if (this.ws) {
      try {
        this.ws.close(1000, 'bye');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (this.bitmap) {
      this.bitmap.close();
      this.bitmap = null;
    }
    this.render();
  }

  private sendWs(obj: Record<string, unknown>, droppable: boolean): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (droppable) {
      const now = performance.now();
      if (now - this.lastMoveSent < 12 || this.ws.bufferedAmount > 4096) return;
      this.lastMoveSent = now;
    }
    this.ws.send(JSON.stringify(obj));
  }

  private sendTouch(type: string, p: { x: number; y: number }, droppable: boolean): void {
    if (!this.bitmap) return;
    const payload: Record<string, unknown> = {
      type,
      x: p.x,
      y: p.y,
      width: this.bitmap.width,
      height: this.bitmap.height,
    };
    if (this.activeEdge) payload.edge = this.activeEdge;
    this.sendWs(payload, droppable);
  }

  private sendButton(name: string): void {
    this.sendWs({ type: 'button', button: name }, false);
  }

  private backGesture(rtl: boolean): void {
    if (rtl) void this.swipe(0.99, 0.5, 0.55, 0.5);
    else void this.swipe(0.01, 0.5, 0.45, 0.5);
  }

  private notificationGesture(): void {
    void this.swipe(0.25, 0.005, 0.25, 0.6);
  }

  private async swipe(x0: number, y0: number, x1: number, y1: number): Promise<void> {
    if (!this.bitmap) return;
    const w = this.bitmap.width;
    const h = this.bitmap.height;
    const steps = 8;

    const sendStep = (type: string, f: number) => {
      const p = toImageCoords(x0 + (x1 - x0) * f, y0 + (y1 - y0) * f, w, h, this.viewRotation);
      const edge = edgeFor(p.x, p.y, w, h);
      const msg: Record<string, unknown> = { type, x: p.x, y: p.y, width: w, height: h };
      if (edge) msg.edge = edge;
      this.sendWs(msg, false);
    };

    sendStep('touch1-down', 0);
    for (let i = 1; i <= steps; i++) {
      await new Promise((r) => setTimeout(r, 16));
      sendStep('touch1-move', i / steps);
    }
    sendStep('touch1-up', 1);
  }

  private bootSelected(): void {
    const sim = this.selectedSim();
    if (!sim) return;
    this.setStatus(`Booting ${sim.name}…`);
    vscode.postMessage({ type: 'boot', paneId: this.id, udid: sim.udid });
  }

  private shutdownSelected(): void {
    const sim = this.selectedSim();
    if (!sim) return;
    this.closeStream();
    this.setStatus(`Shutting down ${sim.name}…`);
    vscode.postMessage({ type: 'shutdown', paneId: this.id, udid: sim.udid, refreshAfter: true });
  }

  private rotateDevice(): void {
    if (!this.selectedUdid) return;
    this.orientationIdx = (this.orientationIdx + 1) % ORIENTATIONS.length;
    vscode.postMessage({
      type: 'rotateDevice',
      paneId: this.id,
      udid: this.selectedUdid,
      value: ORIENTATIONS[this.orientationIdx],
    });
  }

  private rotateView(): void {
    this.viewRotation = (this.viewRotation + 1) % 4;
    this.render();
  }

  private toggleDark(): void {
    if (!this.selectedUdid) return;
    this.dark = !this.dark;
    this.updateButtons();
    vscode.postMessage({ type: 'setDark', paneId: this.id, udid: this.selectedUdid, dark: this.dark });
  }

  private hinge(pose: HingePose): void {
    if (!this.selectedUdid) return;
    vscode.postMessage({ type: 'hinge', paneId: this.id, udid: this.selectedUdid, pose });
  }

  private shake(): void {
    if (!this.selectedUdid) return;
    vscode.postMessage({ type: 'shake', paneId: this.id, udid: this.selectedUdid });
  }

  private faceId(result: FaceIdResult): void {
    if (!this.selectedUdid) return;
    vscode.postMessage({ type: 'faceId', paneId: this.id, udid: this.selectedUdid, result });
  }

  private screenshot(): void {
    if (!this.bitmap) {
      this.showNotice('No frame to capture');
      return;
    }
    const odd = this.viewRotation % 2 === 1;
    const outW = odd ? this.bitmap.height : this.bitmap.width;
    const outH = odd ? this.bitmap.width : this.bitmap.height;
    const off = document.createElement('canvas');
    off.width = outW;
    off.height = outH;
    const ctx = off.getContext('2d');
    if (!ctx) return;
    ctx.translate(outW / 2, outH / 2);
    ctx.rotate((Math.PI / 2) * this.viewRotation);
    ctx.drawImage(this.bitmap, -this.bitmap.width / 2, -this.bitmap.height / 2);
    const pngBase64 = off.toDataURL('image/png');
    vscode.postMessage({
      type: 'saveScreenshot',
      paneId: this.id,
      simName: this.selectedSim()?.name ?? 'device',
      pngBase64,
    });
  }

  private toggleRecord(): void {
    const sim = this.selectedSim();
    if (!sim) return;
    vscode.postMessage({
      type: 'toggleRecord',
      paneId: this.id,
      udid: sim.udid,
      simName: sim.name,
      start: !this.recording,
    });
  }

  private pickFiles(): void {
    if (!this.selectedUdid) return;
    vscode.postMessage({ type: 'pickAndInstallFiles', paneId: this.id, udid: this.selectedUdid });
  }

  private fitRect(cssW: number, cssH: number): { x: number; y: number; w: number; h: number } | null {
    if (!this.bitmap) return null;
    const odd = this.viewRotation % 2 === 1;
    const dw = odd ? this.bitmap.height : this.bitmap.width;
    const dh = odd ? this.bitmap.width : this.bitmap.height;
    const scale = Math.min(cssW / dw, cssH / dh);
    const w = dw * scale;
    const h = dh * scale;
    return { x: (cssW - w) / 2, y: (cssH - h) / 2, w, h };
  }

  private mapPointer(e: PointerEvent, clamp: boolean): { x: number; y: number } | null {
    if (!this.bitmap) return null;
    const rect = this.canvas.getBoundingClientRect();
    const fit = this.fitRect(rect.width, rect.height);
    if (!fit || fit.w <= 0 || fit.h <= 0) return null;
    const dx = (e.clientX - rect.left - fit.x) / fit.w;
    const dy = (e.clientY - rect.top - fit.y) / fit.h;
    if (!clamp && (dx < 0 || dx > 1 || dy < 0 || dy > 1)) return null;
    return toImageCoords(dx, dy, this.bitmap.width, this.bitmap.height, this.viewRotation);
  }

  setStatus(text: string): void {
    this.statusText = text;
    if (this.bitmap) {
      this.bitmap.close();
      this.bitmap = null;
    }
    this.render();
  }

  showNotice(text: string): void {
    this.noticeEl.textContent = text;
    this.noticeEl.classList.add('visible');
    if (this.noticeTimer !== null) window.clearTimeout(this.noticeTimer);
    this.noticeTimer = window.setTimeout(() => {
      this.noticeEl.classList.remove('visible');
    }, 4000);
  }

  render(): void {
    const rect = this.canvasWrap.getBoundingClientRect();
    const cssW = Math.max(1, Math.floor(rect.width));
    const cssH = Math.max(1, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.floor(cssW * dpr);
    const targetH = Math.floor(cssH * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#1e1e1e';
    ctx.fillRect(0, 0, cssW, cssH);

    const fit = this.fitRect(cssW, cssH);
    if (this.bitmap && fit) {
      const odd = this.viewRotation % 2 === 1;
      const iw = odd ? fit.h : fit.w;
      const ih = odd ? fit.w : fit.h;
      ctx.translate(fit.x + fit.w / 2, fit.y + fit.h / 2);
      ctx.rotate((Math.PI / 2) * this.viewRotation);
      ctx.drawImage(this.bitmap, -iw / 2, -ih / 2, iw, ih);
    } else {
      ctx.fillStyle = '#999999';
      ctx.font = '12px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(this.statusText, cssW / 2, cssH / 2, cssW - 16);
    }
    ctx.restore();
  }

  dispose(): void {
    if (this.noticeTimer !== null) window.clearTimeout(this.noticeTimer);
    this.resizeObserver.disconnect();
    this.closeStream();
  }
}

function relayoutPanes(): void {
  panesRow.innerHTML = '';
  panes.forEach((pane, idx) => {
    if (idx > 0) {
      const splitter = document.createElement('div');
      splitter.className = 'splitter';
      const leftPane = panes[idx - 1];
      const rightPane = pane;
      splitter.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        splitter.classList.add('active');
        splitter.setPointerCapture(e.pointerId);
        const startX = e.clientX;
        const leftStart = leftPane.el.getBoundingClientRect().width;
        const rightStart = rightPane.el.getBoundingClientRect().width;
        const total = leftStart + rightStart;

        const onMove = (ev: PointerEvent) => {
          const delta = ev.clientX - startX;
          const newLeft = Math.max(220, Math.min(total - 220, leftStart + delta));
          const newRight = total - newLeft;
          leftPane.el.style.flex = `0 0 ${newLeft}px`;
          rightPane.el.style.flex = `0 0 ${newRight}px`;
        };
        const onUp = () => {
          splitter.classList.remove('active');
          splitter.removeEventListener('pointermove', onMove);
          splitter.removeEventListener('pointerup', onUp);
          splitter.removeEventListener('pointercancel', onUp);
        };
        splitter.addEventListener('pointermove', onMove);
        splitter.addEventListener('pointerup', onUp);
        splitter.addEventListener('pointercancel', onUp);
      });
      panesRow.appendChild(splitter);
    }
    pane.el.style.flex = '1 1 0';
    panesRow.appendChild(pane.el);
  });
}

function addPane(): void {
  const pane = new DevicePane();
  panes.push(pane);
  relayoutPanes();
  if (serverReady) pane.refresh();
  else pane.setStatus('Server not ready');
}

function removePane(pane: DevicePane): void {
  const idx = panes.indexOf(pane);
  if (idx < 0) return;
  panes.splice(idx, 1);
  const udid = pane.selectedUdid;
  pane.dispose();
  relayoutPanes();
  vscode.postMessage({ type: 'paneClosed', paneId: pane.id, udid: udid ?? undefined });
}

addDeviceBtn.addEventListener('click', addPane);

window.addEventListener('message', (event) => {
  const msg = event.data as HostToWebviewMessage | undefined;
  if (!msg || typeof msg !== 'object') return;

  switch (msg.type) {
    case 'serverState':
      serverReady = msg.ready;
      serverPort = msg.port;
      settings = msg.settings;
      topStatus.textContent = msg.ready ? '' : msg.error ?? 'Failed to start baguette';
      if (msg.ready && panes.length === 0) {
        addPane();
      } else {
        for (const p of panes) {
          p.updateButtons();
          if (msg.ready) p.refresh();
        }
      }
      break;

    case 'settingsUpdated':
      settings = msg.settings;
      serverPort = msg.settings.port;
      for (const p of panes) p.updateButtons();
      break;

    case 'simulators': {
      const p = panes.find((x) => x.id === msg.paneId);
      p?.applySimulators(msg.simulators, msg.error);
      break;
    }

    case 'deviceProbe': {
      const p = panes.find((x) => x.id === msg.paneId);
      if (p && p.selectedUdid === msg.probe.udid) {
        p.foldable = msg.probe.foldable;
        p.dark = msg.probe.dark;
        p.updateButtons();
      }
      break;
    }

    case 'reconnectStream': {
      const p = panes.find((x) => x.id === msg.paneId);
      if (p && p.selectedUdid === msg.udid) p.startStream();
      break;
    }

    case 'recordingState': {
      const p = panes.find((x) => x.id === msg.paneId);
      if (p) {
        p.recording = msg.recording;
        p.updateButtons();
      }
      break;
    }

    case 'notice': {
      const p = panes.find((x) => x.id === msg.paneId);
      p?.showNotice(msg.text);
      break;
    }

    case 'paneStatus': {
      const p = panes.find((x) => x.id === msg.paneId);
      p?.setStatus(msg.text);
      break;
    }

    case 'refreshAll':
      for (const p of panes) p.refresh();
      break;
  }
});

vscode.postMessage({ type: 'ready' });
