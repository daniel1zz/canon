import type { Database } from "bun:sqlite";

/**
 * Beats `entry`'s heartbeat every `ms` from a worker thread with its own connection, until stopped (BR-2049). Git and
 * most project steps run synchronously and block this process's event loop, so a timer here cannot fire through one
 * long step; the worker's loop is its own. The worker is inline code, so a compiled canon needs no extra entrypoint.
 */
export function startBeater(db: Database, entry: number, ms: number): { stop(): void } {
  const code = `import { Database } from "bun:sqlite";
const db = new Database(${JSON.stringify(db.filename)});
db.exec("PRAGMA busy_timeout = 5000;");
const beat = db.query("UPDATE queue SET heartbeat = ? WHERE id = ? AND state = 'landing'");
const tick = () => { try { beat.run(new Date().toISOString(), ${entry}); } catch {} };
tick();
setInterval(tick, ${Math.max(10, Math.round(ms))});
`;
  const url = URL.createObjectURL(new Blob([code], { type: "application/typescript" }));
  const worker = new Worker(url);
  return {
    stop: () => {
      worker.terminate();
      URL.revokeObjectURL(url);
    },
  };
}
