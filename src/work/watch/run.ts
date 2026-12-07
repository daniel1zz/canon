import { writeSync } from "node:fs";

/**
 * Runs `command` in `cwd` with its output appended to the log behind `fd`. With `stop`, it runs in a process group of its
 * own and the whole group gets SIGTERM when `stop` aborts, so a revert probe can end everything it started (BR-2535).
 */
export async function runLogged(command: string, cwd: string, fd: number, env?: Record<string, string>, stop?: AbortSignal): Promise<number> {
  writeSync(fd, `$ ${command}\n`);
  const proc = Bun.spawn(["sh", "-c", command], { cwd, stdout: fd, stderr: fd, stdin: "ignore", ...(stop ? { detached: true } : {}), ...(env ? { env: { ...(process.env as Record<string, string>), ...env } } : {}) });
  const end = () => {
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      // reason: the group already ended
    }
  };
  stop?.addEventListener("abort", end, { once: true });
  if (stop?.aborted) end();
  try {
    return await proc.exited;
  } finally {
    stop?.removeEventListener("abort", end);
  }
}

/** One shell word. */
export const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;
