import type { Workspace } from "../work/workspace.ts";
import { skillsSource } from "./install.ts";
import { assetsStatus, updateNotice } from "./update.ts";

/** The update notice (BR-2085); a missing skills source is reported on the same line, never hidden. */
export function noticeUpdates(ws: Workspace, out: (line: string) => void) {
  const source = skillsSource();
  if (!source.ok) return out(`canon project files: cannot check for updates (${source.error.message})`);
  const st = assetsStatus(ws.root, source.value);
  if (!st.ok) return out(`canon project files: cannot check for updates (${st.error.message})`);
  const n = updateNotice(st.value);
  if (n) out(n);
}
