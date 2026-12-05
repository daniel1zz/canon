---
title: canon init、install、update 装上记录负责人消息的 UserPromptSubmit hook
status: active
business: 项目设置
---

<!-- 提议的新规则（C-818）：领域 install，设计负责人用 canon rule new --domain install 分配编号；测试里暂用 BR-OWNER-INSTALL 指它 -->

## 规则

本条只适用于按 BR-2459 选中的 Claude 目标；Codex 目标不装这个 hook。

`canon init`、`canon install`、`canon update` 在合并会话 hook（BR-2087）的同一次写入里，确保项目的 `.claude/settings.json` 的 `hooks.UserPromptSubmit` 里有一个条目，命令是 `canon owner record --hook || echo 'canon owner record failed or canon is not on PATH: this message was not recorded in the owner inbox' >&2`（它记什么见 BR-OWNER-RECORD，D-178）；已经有就不动，`hooks.UserPromptSubmit` 里别的条目和文件里别的设置原样保留。缺这一项时，`canon update --check` 把它列为过期：`hook: canon owner record --hook when the owner sends a message (.claude/settings.json)`，退出码 1。`canon uninstall` 和 canon 的其他条目一起删掉它（BR-2278）。

这个 hook 不挡负责人的消息：Claude Code 把这个事件里退出码 0 的标准输出当作给模型的上下文，所以 `echo` 写到标准错误、不写标准输出；canon 不在 PATH 上时这一行以 0 结束，消息照常送到会话。

## 例子

- 新项目 `canon init` → `hooks.UserPromptSubmit` 里有命令是 `canon owner record --hook || echo ... >&2` 的条目
- 已有别的 UserPromptSubmit 条目 → `canon install` 保留它，另加这一条
- 已经装过 → `canon install` 不改文件；`canon update --check` 不列它
- 删掉这一条后 `canon update --check` → 退出码 1，列出 `hook: canon owner record --hook when the owner sends a message (.claude/settings.json)`；`canon install` 后退出码 0
- PATH 上没有 canon 时用 shell 执行这条命令 → 标准输出为空，标准错误有 `this message was not recorded in the owner inbox`，退出码 0
- `canon uninstall` 的变更里 → 这一条被删掉
