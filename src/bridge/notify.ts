import { type ChildProcess, execFile, spawn } from "node:child_process";
import type { BridgeConfig } from "./config.ts";

/** Desktop notifications (macOS Notification Center, or notify-send on Linux). Best effort. */
export class Notifier {
  private readonly enabled: boolean;
  private readonly log: (message: string) => void;

  constructor(config: BridgeConfig, log: (message: string) => void) {
    this.enabled = config.notify && (process.platform === "darwin" || process.platform === "linux");
    this.log = log;
  }

  send(title: string, message: string): void {
    if (!this.enabled) return;
    const body = message.replace(/\s+/g, " ").slice(0, 240);
    const done = (error: Error | null) => {
      if (error) this.log(`notification failed: ${error.message}`);
    };
    if (process.platform === "darwin") {
      const script = `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)} sound name "Glass"`;
      execFile("/usr/bin/osascript", ["-e", script], { timeout: 10_000 }, done);
    } else {
      execFile("notify-send", ["--app-name=pi-delegate", title, body], { timeout: 10_000 }, done);
    }
  }
}

/**
 * Keeps the machine from idle-sleeping while work is running (macOS
 * `caffeinate -i`). Display sleep and closing the lid are not prevented.
 */
export class KeepAwake {
  private readonly enabled: boolean;
  private child: ChildProcess | undefined;

  constructor(config: BridgeConfig) {
    this.enabled = config.keepAwake && process.platform === "darwin";
  }

  set(active: boolean): void {
    if (!this.enabled) return;
    if (active && !this.child) {
      // -w: also exit if this process dies, so a crash never leaves the machine awake.
      this.child = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
      this.child.once("exit", () => {
        this.child = undefined;
      });
      this.child.unref();
    } else if (!active && this.child) {
      this.child.kill();
      this.child = undefined;
    }
  }

  get active(): boolean {
    return this.child !== undefined;
  }
}
