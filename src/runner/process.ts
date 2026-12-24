import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { connect, createServer } from "node:net";
import { track } from "../exec.ts";
import { t } from "../say.ts";

/** A free TCP port on this machine; the one asked for, or an error when it is taken. */
export function freePort(wanted = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(wanted, "127.0.0.1", () => {
      const address = s.address();
      s.close(() => (typeof address === "object" && address ? resolve(address.port) : reject()));
    });
  });
}

const accepts = (port: number, host: string) =>
  new Promise<boolean>((resolve) => {
    const c = connect(port, host);
    c.once("connect", () => {
      c.destroy();
      resolve(true);
    });
    c.once("error", () => resolve(false));
  });

/**
 * The same port for a checkout every time, while nothing else is on it: a browser keeps what a page
 * stores by address, so a new one would look as if the product had forgotten.
 */
export async function usualPort(checkout: string): Promise<number> {
  const port = 14000 + (createHash("sha256").update(checkout).digest().readUInt32BE(0) % 16000);
  if ((await accepts(port, "127.0.0.1")) || (await accepts(port, "::1"))) return freePort();
  return freePort(port).catch(() => freePort());
}

export interface Started {
  port: number;
  url: string;
  stop(): Promise<void>;
  /** Settles when the component ends, by itself or stopped. */
  ended: Promise<void>;
  output(): string;
}

/**
 * Starts a component's command through the shell with PORT set, in its own process group so that
 * stopping it stops everything it started, and waits until the port accepts connections.
 */
export async function startServer(
  command: string,
  cwd: string,
  opts: { port?: number; inherit?: boolean; timeoutMs?: number } = {},
): Promise<Started> {
  const port = opts.port ?? (await freePort());
  const child: ChildProcess = spawn("sh", ["-c", command], {
    cwd,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
    stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    detached: true,
  });
  track(child, true);
  let log = "";
  child.stdout?.on("data", (d) => {
    log += d;
  });
  child.stderr?.on("data", (d) => {
    log += d;
  });
  let exited = false;
  const ended = new Promise<void>((resolve) => {
    child.once("exit", () => {
      exited = true;
      resolve();
    });
  });
  const stop = async () => {
    if (exited || child.pid === undefined) return;
    const gone = new Promise((r) => child.once("exit", r));
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {}
    }, 3000);
    await gone;
    clearTimeout(timer);
  };
  const deadline = Date.now() + (opts.timeoutMs ?? 20000);
  // Many development servers listen on "localhost", which may be the IPv6 address alone.
  let host = "127.0.0.1";
  while (!(await accepts(port, host))) {
    host = host === "::1" ? "127.0.0.1" : "::1";
    if (exited)
      throw new Error(
        t(
          `"${command}" ended before it was up\n${log.trim()}`,
          `「${command}」が立ち上がる前に終わりました\n${log.trim()}`,
        ),
      );
    if (Date.now() > deadline) {
      await stop();
      throw new Error(
        t(
          `"${command}" did not listen on PORT (${port}). See whether start uses that port\n${log.trim()}`,
          `「${command}」が PORT（${port}）で待ち受けませんでした。start がこのポートを使うか確かめてください\n${log.trim()}`,
        ),
      );
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    port,
    url: `http://${host === "::1" ? "localhost" : host}:${port}`,
    stop,
    ended,
    output: () => log,
  };
}
