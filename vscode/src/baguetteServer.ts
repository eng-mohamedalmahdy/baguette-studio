import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** Owns the `baguette serve` sidecar. Reuses an already-running server if one exists. */
export class BaguetteServer {
  private proc: ChildProcess | null = null;
  private startPromise: Promise<string | null> | null = null;
  private _port: number;
  private generation = 0;

  constructor(
    private readonly extensionPath: string,
    port = 8421,
  ) {
    this._port = port;
  }

  get port(): number {
    return this._port;
  }

  setPort(port: number): void {
    if (port !== this._port) {
      this.stop();
      this._port = port;
    }
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this._port}`;
  }

  get simulatorsUrl(): string {
    return `${this.baseUrl}/simulators`;
  }

  async isUp(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    try {
      const res = await fetch(this.simulatorsUrl, { signal: controller.signal });
      return res.status >= 200 && res.status < 400;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Bundled copy (extracted once per version), else a user-installed one. */
  findBinary(): string | null {
    const bundled = this.extractBundled();
    if (bundled) return bundled;

    const candidates = ['/opt/homebrew/bin/baguette', '/usr/local/bin/baguette'];
    for (const candidate of candidates) {
      if (this.isExecutable(candidate)) return candidate;
    }

    // Fall back to the user's login shell PATH (VS Code launched from Dock has a minimal PATH).
    try {
      const out = execFileSync('/bin/zsh', ['-lc', 'command -v baguette'], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .trim()
        .split('\n')
        .pop()
        ?.trim();
      if (out && this.isExecutable(out)) return out;
    } catch {
      // ignore
    }
    return null;
  }

  private isExecutable(filePath: string): boolean {
    try {
      accessSync(filePath, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  private extractBundled(): string | null {
    const resDir = join(this.extensionPath, 'resources', 'baguette');
    const tgz = join(resDir, 'baguette-macos-arm64.tar.gz');
    const versionFile = join(resDir, 'VERSION');
    if (!existsSync(tgz) || !existsSync(versionFile)) return null;

    const version = readFileSync(versionFile, 'utf8').trim();
    if (!version) return null;

    const appSupportDir = join(homedir(), 'Library', 'Application Support', 'BaguetteStudio', version);
    const readyFile = join(appSupportDir, '.ready');

    const locateBin = (): string | null => {
      if (!existsSync(appSupportDir)) return null;
      const entries = readdirSync(appSupportDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const candidate = join(appSupportDir, entry.name, 'baguette');
          if (this.isExecutable(candidate)) return candidate;
        }
      }
      const direct = join(appSupportDir, 'baguette');
      return this.isExecutable(direct) ? direct : null;
    };

    if (existsSync(readyFile)) {
      const existing = locateBin();
      if (existing) return existing;
    }

    const tmpDir = `${appSupportDir}.tmp-${process.pid}-${Date.now()}`;
    try {
      mkdirSync(dirname(appSupportDir), { recursive: true });
      mkdirSync(tmpDir, { recursive: true });
      execFileSync('/usr/bin/tar', ['-xzf', tgz, '-C', tmpDir], {
        stdio: 'ignore',
        timeout: 30_000,
      });
      writeFileSync(join(tmpDir, '.ready'), version, 'utf8');
      try {
        rmSync(appSupportDir, { recursive: true, force: true });
        renameSync(tmpDir, appSupportDir);
      } catch {
        // Another window may have extracted concurrently; clean up our temp dir and check target.
        rmSync(tmpDir, { recursive: true, force: true });
      }
      return locateBin();
    } catch {
      rmSync(tmpDir, { recursive: true, force: true });
      return null;
    }
  }

  /** Ensures `baguette serve` is running. Returns null on success or a human-readable error. */
  async ensureRunning(): Promise<string | null> {
    if (this.startPromise) return this.startPromise;
    const gen = this.generation;
    this.startPromise = this.doEnsureRunning(gen).finally(() => {
      if (this.generation === gen) this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doEnsureRunning(gen: number): Promise<string | null> {
    if (await this.isUp()) return null;
    if (this.generation !== gen) return 'Server startup cancelled';

    if (process.platform !== 'darwin') {
      return `Unsupported OS (${process.platform}). iOS Simulator (Baguette) requires macOS on Apple Silicon with Xcode.`;
    }
    if (process.arch !== 'arm64') {
      return `Unsupported CPU (${process.arch}). Baguette ships Apple Silicon (arm64) builds only; Intel Macs are not supported.`;
    }

    const bin = this.findBinary();
    if (!bin) {
      return 'baguette not found. Bundled copy missing and none installed (brew install baguette).';
    }

    let exitCode: number | null = null;
    let spawnError: string | null = null;

    try {
      const child = spawn(bin, ['serve', '--port', String(this._port)], {
        stdio: 'ignore',
      });
      this.proc = child;
      child.on('exit', (code) => {
        exitCode = code ?? 1;
        if (this.proc === child) this.proc = null;
      });
      child.on('error', (err) => {
        spawnError = err.message;
        if (this.proc === child) this.proc = null;
      });
    } catch (err) {
      return `Failed to start baguette: ${err instanceof Error ? err.message : String(err)}`;
    }

    for (let i = 0; i < 40; i++) {
      if (this.generation !== gen) return 'Server startup cancelled';
      if (await this.isUp()) return null;
      if (spawnError) return `Failed to start baguette: ${spawnError}`;
      if (exitCode !== null) {
        return `baguette exited with code ${exitCode}. Try running \`baguette serve\` in a terminal.`;
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    return `baguette did not come up on port ${this._port} within 10s.`;
  }

  stop(): void {
    this.generation += 1;
    this.startPromise = null;
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }
}
