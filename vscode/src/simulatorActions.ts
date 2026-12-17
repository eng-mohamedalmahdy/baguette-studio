import { ChildProcess, execFile, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { BaguetteServer } from './baguetteServer';
import { routeDroppedFile, sanitizeFileName } from './coordinates';
import { DeviceProbeResult, FaceIdResult, HingePose, OrientationValue, SimulatorInfo } from './protocol';

const execFileAsync = promisify(execFile);

const UDID_PATTERN = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const VALID_ORIENTATIONS = new Set<OrientationValue>([
  'portrait',
  'landscape-left',
  'portrait-upside-down',
  'landscape-right',
]);
const VALID_HINGE_POSES = new Set<HingePose>(['closed', 'open', 'flat']);
const VALID_FACE_ID = new Set<FaceIdResult>(['match', 'nomatch']);

const MAX_INLINE_DROP_BYTES = 100 * 1024 * 1024; // 100 MiB safety cap for base64 drops
const MAX_INLINE_DROP_BASE64_LEN = Math.ceil((MAX_INLINE_DROP_BYTES * 4) / 3) + 64;
const MAX_SCREENSHOT_BASE64_LEN = Math.ceil((25 * 1024 * 1024 * 4) / 3) + 64; // 25 MiB PNG cap
const MAX_DROP_FILE_COUNT = 20;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertValidUdid(udid: string): void {
  if (!UDID_PATTERN.test(udid)) {
    throw new Error(`Invalid simulator UDID: ${udid}`);
  }
}

function formatTimestamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

interface RecordingSession {
  proc: ChildProcess;
  filePath: string;
}

export class SimulatorActions {
  private readonly recordings = new Map<string, RecordingSession>();

  constructor(private readonly server: BaguetteServer) {}

  async listSimulators(): Promise<SimulatorInfo[]> {
    const res = await fetch(`${this.server.baseUrl}/simulators.json`);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    const root = (await res.json()) as {
      running?: Array<{ udid: string; name: string; state?: string; runtime?: string }>;
      available?: Array<{ udid: string; name: string; state?: string; runtime?: string }>;
    };

    const seen = new Set<string>();
    const list: SimulatorInfo[] = [];
    for (const group of [root.running ?? [], root.available ?? []]) {
      for (const item of group) {
        if (!item?.udid || seen.has(item.udid)) continue;
        seen.add(item.udid);
        const state = item.state ?? '?';
        list.push({
          udid: item.udid,
          name: item.name,
          state,
          runtime: item.runtime ?? '',
          booted: state === 'Booted',
        });
      }
    }
    list.sort((a, b) => Number(b.booted) - Number(a.booted));
    return list;
  }

  async probeDevice(udid: string): Promise<DeviceProbeResult> {
    assertValidUdid(udid);
    let foldable = false;
    let dark = false;

    const getJson = async (path: string): Promise<Record<string, unknown> | null> => {
      try {
        const res = await fetch(`${this.server.baseUrl}/simulators/${udid}/${path}`);
        if (!res.ok) return null;
        return (await res.json()) as Record<string, unknown>;
      } catch {
        return null;
      }
    };

    const [hinge, iface] = await Promise.all([getJson('hinge'), getJson('interface.json')]);
    if (hinge && hinge.foldable === true) foldable = true;
    if (iface && iface.appearance === 'dark') dark = true;

    return { udid, foldable, dark };
  }

  async post(udid: string, path: string, body?: Record<string, unknown>): Promise<void> {
    assertValidUdid(udid);
    const res = await fetch(`${this.server.baseUrl}/simulators/${udid}/${path}`, {
      method: 'POST',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
  }

  boot(udid: string): Promise<void> {
    return this.post(udid, 'boot');
  }

  shutdown(udid: string): Promise<void> {
    return this.post(udid, 'shutdown');
  }

  async rotateDevice(udid: string, value: OrientationValue): Promise<void> {
    if (!VALID_ORIENTATIONS.has(value)) {
      throw new Error(`Invalid orientation: ${String(value)}`);
    }
    return this.post(udid, `orientation?value=${encodeURIComponent(value)}`);
  }

  setDark(udid: string, dark: boolean): Promise<void> {
    return this.post(udid, 'interface', { appearance: dark ? 'dark' : 'light' });
  }

  async setHinge(udid: string, pose: HingePose): Promise<void> {
    if (!VALID_HINGE_POSES.has(pose)) {
      throw new Error(`Invalid hinge pose: ${String(pose)}`);
    }
    await this.post(udid, `hinge?pose=${encodeURIComponent(pose)}`);
    await new Promise((r) => setTimeout(r, 400));
  }

  shake(udid: string): Promise<void> {
    return this.post(udid, 'shake');
  }

  async faceId(udid: string, result: FaceIdResult): Promise<string> {
    assertValidUdid(udid);
    if (!VALID_FACE_ID.has(result)) {
      throw new Error(`Invalid Face ID result: ${String(result)}`);
    }
    const notifName = `com.apple.BiometricKit_Sim.pearl.${result}`;
    try {
      await execFileAsync('/usr/bin/xcrun', ['simctl', 'spawn', udid, 'notifyutil', '-p', notifName], {
        timeout: 10_000,
      });
      return result === 'match' ? 'Face ID: matching face' : 'Face ID: non-matching face';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Face ID failed: ${msg}`);
    }
  }

  async saveScreenshot(simName: string, pngBase64: string): Promise<string> {
    if (typeof pngBase64 !== 'string' || pngBase64.length === 0 || pngBase64.length > MAX_SCREENSHOT_BASE64_LEN) {
      throw new Error('Invalid or oversized screenshot payload');
    }
    const stripped = pngBase64.replace(/^data:image\/png;base64,/, '');
    const buf = Buffer.from(stripped, 'base64');
    if (buf.length < PNG_SIGNATURE.length || !buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      throw new Error('Screenshot payload is not a valid PNG');
    }
    const dir = join(homedir(), 'Pictures', 'BaguetteStudio');
    mkdirSync(dir, { recursive: true });
    const fileName = `${sanitizeFileName(simName)}-${formatTimestamp()}.png`;
    const filePath = join(dir, fileName);
    writeFileSync(filePath, buf);
    this.revealInFinder(filePath);
    return filePath;
  }

  startRecording(recordingKey: string, udid: string, simName: string, onExit?: () => void): void {
    assertValidUdid(udid);
    if (this.recordings.has(recordingKey)) return;

    const bin = this.server.findBinary();
    if (!bin) {
      throw new Error('baguette binary not found');
    }

    const dir = join(homedir(), 'Movies', 'BaguetteStudio');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `${sanitizeFileName(simName)}-${formatTimestamp()}.mp4`);
    const proc = spawn(bin, ['record', '--udid', udid, '--output', filePath], {
      stdio: 'ignore',
    });

    this.recordings.set(recordingKey, { proc, filePath });
    const handleStopped = () => {
      const current = this.recordings.get(recordingKey);
      if (current?.proc === proc) {
        this.recordings.delete(recordingKey);
        onExit?.();
      }
    };
    proc.on('exit', handleStopped);
    proc.on('error', handleStopped);
  }

  async stopRecording(recordingKey: string): Promise<string | null> {
    const session = this.recordings.get(recordingKey);
    if (!session) return null;
    this.recordings.delete(recordingKey);

    const { proc, filePath } = session;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      proc.once('exit', done);
      // SIGINT lets baguette flush a playable MP4 file.
      try {
        proc.kill('SIGINT');
      } catch {
        done();
      }
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, 10_000);
    });

    if (existsSync(filePath)) {
      this.revealInFinder(filePath);
      return filePath;
    }
    return null;
  }

  async stopAllRecordings(): Promise<void> {
    const ids = [...this.recordings.keys()];
    await Promise.all(ids.map((id) => this.stopRecording(id)));
  }

  async stopRecordingsWithPrefix(prefix: string): Promise<void> {
    const keys = [...this.recordings.keys()].filter((k) => k.startsWith(prefix));
    await Promise.all(keys.map((k) => this.stopRecording(k)));
  }

  /** Handles files picked via host dialog (`allowHostPaths=true`) or dropped from webview (`allowHostPaths=false`). */
  async handleFiles(
    udid: string,
    files: Array<{ name: string; path?: string; base64?: string }>,
    allowHostPaths: boolean,
  ): Promise<string> {
    assertValidUdid(udid);
    if (!Array.isArray(files) || files.length === 0) return 'No files selected';
    if (files.length > MAX_DROP_FILE_COUNT) {
      return `Too many files (${files.length}); send at most ${MAX_DROP_FILE_COUNT} at a time`;
    }

    const tempDirs: string[] = [];
    const errors: string[] = [];

    try {
      for (const file of files) {
        const displayName = sanitizeFileName(basename(file.name || 'file'), 'file');
        let resolvedPath = allowHostPaths ? file.path : undefined;

        if (!resolvedPath) {
          if (typeof file.base64 !== 'string' || file.base64.length === 0) {
            errors.push(`${displayName}: use Install / Send File button for .app bundles or folders`);
            continue;
          }
          if (file.base64.length > MAX_INLINE_DROP_BASE64_LEN) {
            errors.push(`${displayName}: file too large for drop; use Install / Send File button`);
            continue;
          }
          const buf = Buffer.from(file.base64, 'base64');
          if (buf.byteLength > MAX_INLINE_DROP_BYTES) {
            errors.push(`${displayName}: file too large for drop; use Install / Send File button`);
            continue;
          }
          const tmp = mkdtempSync(join(tmpdir(), 'baguette-drop-'));
          tempDirs.push(tmp);
          resolvedPath = join(tmp, displayName);
          writeFileSync(resolvedPath, buf);
        }

        const route = routeDroppedFile(resolvedPath);
        if (route === 'filesApp') {
          const err = this.copyToFilesApp(udid, resolvedPath, displayName);
          if (err) errors.push(err);
          continue;
        }

        const args =
          route === 'install'
            ? ['simctl', 'install', udid, resolvedPath]
            : ['simctl', 'addmedia', udid, resolvedPath];
        try {
          await execFileAsync('/usr/bin/xcrun', args, { timeout: 60_000 });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const lastLine = msg.trim().split('\n').pop() ?? msg;
          errors.push(`${displayName}: ${lastLine}`);
        }
      }
    } finally {
      for (const dir of tempDirs) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }

    return errors.length === 0 ? `Added ${files.length} file(s)` : errors[0];
  }

  private copyToFilesApp(udid: string, srcPath: string, displayName: string): string | null {
    try {
      const groupsDir = join(
        homedir(),
        'Library',
        'Developer',
        'CoreSimulator',
        'Devices',
        udid,
        'data',
        'Containers',
        'Shared',
        'AppGroup',
      );
      if (!existsSync(groupsDir)) {
        return `${displayName}: open the Files app once in the simulator, then drop again`;
      }
      const marker = 'group.com.apple.FileProvider.LocalStorage';
      let targetGroup: string | null = null;
      for (const entry of readdirSync(groupsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const meta = join(groupsDir, entry.name, '.com.apple.mobile_container_manager.metadata.plist');
        if (!existsSync(meta)) continue;
        const content = readFileSync(meta, 'latin1');
        if (content.includes(marker)) {
          targetGroup = join(groupsDir, entry.name);
          break;
        }
      }
      if (!targetGroup) {
        return `${displayName}: open the Files app once in the simulator, then drop again`;
      }
      const destDir = join(targetGroup, 'File Provider Storage');
      mkdirSync(destDir, { recursive: true });
      copyFileSync(srcPath, join(destDir, displayName));
      return null;
    } catch (err) {
      return `${displayName}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private revealInFinder(filePath: string): void {
    if (process.platform !== 'darwin') return;
    execFile('/usr/bin/open', ['-R', filePath], () => {
      // best effort
    });
  }
}
