import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { project, sh } from "../../../work/testkit.ts";
import { quotedIn } from "./close.ts";
import { pathOn } from "./docs.ts";

test("BR-2453: a finding attached to a feature finds the feature's file on main, so its quote can be checked", () => {
  const root = project();
  mkdirSync(join(root, "canon/features"), { recursive: true });
  writeFileSync(join(root, "canon/features/F-4.md"), "---\nid: F-4\ntitle: 模块\nstatus: active\n---\n\n## 成功标准\n\n- S4 负责人选的一天实际使用中，没有测试超时。\n");
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "feature");
  expect(pathOn(root, "main", "F-4")).toBe("canon/features/F-4.md");
  const r = quotedIn(root, "main", "main", 1, ["F-4"], "负责人选的一天实际使用中");
  expect(r.ok && r.value).toBe("F-4");
});
