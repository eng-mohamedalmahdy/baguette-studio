import { execFile } from 'node:child_process';

const HIDE_SCRIPT = `
tell application "System Events"
  if exists process "Simulator" then set visible of process "Simulator" to false
end tell
`.trim();

/**
 * Hides Simulator.app on macOS when a debug session or task launches it,
 * so the device stays visible only inside the VS Code view.
 */
export class SimulatorHider {
  private timer: NodeJS.Timeout | null = null;
  private remaining = 0;
  private disposed = false;

  constructor(private isEnabled: () => boolean) {}

  hideSoon(): void {
    if (this.disposed || process.platform !== 'darwin' || !this.isEnabled()) return;
    // Simulator.app may launch late during a build; retry every 2s for ~2 minutes.
    // Resetting remaining deduplicates overlapping debug/task triggers.
    this.remaining = 60;
    if (this.timer) return;
    this.tick();
  }

  private tick(): void {
    if (this.disposed || this.remaining <= 0 || !this.isEnabled()) {
      this.cancel();
      return;
    }
    this.remaining -= 1;
    execFile('/usr/bin/osascript', ['-e', HIDE_SCRIPT], { timeout: 3000 }, (err) => {
      if (err || this.disposed || this.remaining <= 0 || !this.isEnabled()) {
        this.cancel();
        return;
      }
      this.timer = setTimeout(() => {
        this.timer = null;
        this.tick();
      }, 2000);
    });
  }

  cancel(): void {
    this.remaining = 0;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }
}
