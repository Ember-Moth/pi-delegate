import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configFingerprint, loadConfig } from "./config.ts";
import { processAlive } from "./manager.ts";
import { type CallContext, Service } from "./service.ts";
import { serveSocket } from "./socket.ts";

/**
 * Read the daemon's client token, creating it (readable only by this user) if
 * needed. Creation is exclusive, so processes starting at the same moment
 * agree on one token.
 */
export function ensureToken(path: string): string {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (existsSync(path)) {
      const token = readFileSync(path, "utf8").trim();
      if (token) return token;
      // Another process created the file and is about to write it.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      continue;
    }
    const token = randomBytes(24).toString("base64url");
    try {
      writeFileSync(path, `${token}\n`, { mode: 0o600, flag: "wx" });
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error(`could not read the pi-delegate token at ${path}`);
}

/**
 * The background daemon: owns all jobs and teams so they outlive Claude Code
 * sessions, serves every bridge (and team members' tools) on one socket, and
 * exits after a quiet period without work or clients.
 */
export async function runDaemon(version: string): Promise<void> {
  const config = loadConfig();
  mkdirSync(config.home, { recursive: true });
  const logFile = join(config.home, "daemon.log");
  const log = (message: string) => {
    try {
      appendFileSync(logFile, `${new Date().toISOString()} [daemon ${process.pid}] ${message}\n`);
    } catch {
      // nowhere else to report
    }
  };

  // One daemon per home: a lock directory holding the owner's pid.
  const lockDir = join(config.home, "daemon.lock");
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), `${process.pid}\n`);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let owner = 0;
      try {
        owner = Number(readFileSync(join(lockDir, "pid"), "utf8").trim());
      } catch {
        // being created
      }
      if (owner && processAlive(owner)) return; // another daemon runs; nothing to do
      if (!owner) await new Promise((resolve) => setTimeout(resolve, 200));
      rmSync(lockDir, { recursive: true, force: true });
    }
  }

  const token = ensureToken(config.tokenPath);
  const fingerprint = configFingerprint(process.env);
  const service = new Service(config, log, config.socketPath);
  await service.start();

  let connections = 0;
  let quietSince = Date.now();
  let stopping = false;

  const stop = async (reason: string, code = 0) => {
    if (stopping) return;
    stopping = true;
    log(`stopping (${reason})`);
    await service.shutdown().catch(() => {});
    try {
      unlinkSync(config.socketPath);
    } catch {
      // already gone
    }
    rmSync(lockDir, { recursive: true, force: true });
    process.exit(code);
  };

  const busy = () => service.busy || service.teams.activeCount > 0;

  const server = await serveSocket(
    config.socketPath,
    async (method, params, context) => {
      if (method === "member") {
        return service.memberOp(
          String(params.teamId),
          String(params.member),
          String(params.token),
          String(params.op),
          (params.args ?? {}) as Record<string, unknown>,
        );
      }
      if (method === "hello") {
        if (params.token !== token) throw new Error("invalid pi-delegate client token");
        context.session.authenticated = true;
        return { version, pid: process.pid, fingerprint, busy: busy() };
      }
      if (!context.session.authenticated) throw new Error("say hello first");
      switch (method) {
        case "call":
          return service.call(
            String(params.tool),
            (params.args ?? {}) as Record<string, unknown>,
            (params.ctx ?? {}) as CallContext,
            {
              progress: context.progress,
              signal: context.signal,
            },
          );
        case "watch":
          return service.watch(
            String(params.target),
            String(params.session ?? ""),
            Number(params.timeoutMs ?? 3_600_000),
            context.signal,
          );
        case "shutdown":
          if (busy() && params.force !== true) return { stopped: false, reason: "jobs or teams are active" };
          setTimeout(() => void stop("asked to shut down"), 50);
          return { stopped: true };
        default:
          throw new Error(`unknown method ${method}`);
      }
    },
    (count) => {
      connections = count;
      quietSince = Date.now();
    },
  );

  const idleCheck = setInterval(() => {
    if (busy() || connections > 0) {
      quietSince = Date.now();
      return;
    }
    if (Date.now() - quietSince >= config.daemonIdleS * 1000) void stop("idle");
  }, 5000);
  idleCheck.unref();

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void stop(signal));
  process.on("uncaughtException", (error) => log(`uncaught exception: ${error.stack ?? String(error)}`));
  process.on("unhandledRejection", (error) => log(`unhandled rejection: ${String(error)}`));
  log(`pi-delegate daemon ${version} ready on ${config.socketPath} (home ${config.home})`);
  // Keep the process alive while the server listens.
  await new Promise<void>((resolve) => server.on("close", () => resolve()));
}
