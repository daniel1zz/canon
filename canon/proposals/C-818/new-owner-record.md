---
title: 负责人在主会话里发的每条消息由 UserPromptSubmit hook 记进本机协调库的收件箱，派出的 worker 和子 agent 的不记，记不下也不挡消息
status: active
business: 负责人消息
---

<!-- 提议的新规则（C-818）：领域 work/humans，新业务“负责人消息”（见 README-business.md）；测试里暂用 BR-OWNER-RECORD 指它 -->

## 规则

`canon owner record --hook` 由 BR-OWNER-INSTALL 装的 UserPromptSubmit hook 运行，从标准输入读 Claude Code 的 hook 输入（JSON 对象：`session_id`、`cwd`、`hook_event_name`、`prompt`，子 agent 里还有 `agent_id`），按 `cwd` 找到协调数据库（`cwd` 缺失或为空时用当前目录），把这条消息记进收件箱（D-178）：

- 记下一条消息：编号（收件箱里从 1 起递增，之后的命令用 `#n` 指它）、记下的时间、会话（`session_id`，显示成 `agent:<会话前 8 位>`）、原文（`prompt` 一个字也不改，包括换行和 Claude Code 展开的粘贴内容）。这条消息算**未处理**，直到 `canon owner resolve`（BR-OWNER-RESOLVE）处理它。
- 原文只存在本机协调库里（git 公共目录下，不提交），不写进仓库里的任何文件，也不写进事件表。
- 成功时标准输出为空（这个事件退出码 0 的标准输出会进模型的上下文），退出码 0。同样的话发两次就记两条。

不记、什么也不输出、退出码 0 的情形：

- 派出的 worker：环境里有 `CLAUDE_DELEGATE_CHILD=1`（BR-2468），或者启动方设了 `CANON_SUBAGENT`（BR-2495）；
- 子 agent：hook 输入里有非空的 `agent_id`；
- `prompt` 去掉首尾空白后是空的。

记不下时不挡负责人的消息：hook 输入不是 JSON 对象、`hook_event_name` 不是 `UserPromptSubmit`、没有非空的 `session_id`、`prompt` 不是字符串、`cwd` 不在 git 仓库里、或协调数据库打不开或写不进时，在标准错误写一行 `canon owner record: <原因>; this message was not recorded`，标准输出为空，什么也不记，退出码 0。不带 `--hook` 运行是用法错误，退出码 2。

已知限制（D-54）：

- Claude Code 在负责人自己打的消息之外，也对会话范围的定时任务（包括 `/loop` 的每一轮）、后台子 agent 向主会话汇报、别的会话发给主会话的消息触发这个事件，hook 输入里没有字段能把它们和负责人打的话分开，所以它们照样记成负责人消息，由会话用 `none:` 处理。
- worker 只按上面两个环境变量认，不读进程表：启动方两个都没设的 worker 会话，它收到的提示也会被记下。

## 例子

- 主会话里负责人发“你还没设计火器”，hook 输入 `{"session_id":"3b9f74d5-5bc9-4f0c","cwd":"<项目>","hook_event_name":"UserPromptSubmit","prompt":"你还没设计火器"}` → 退出码 0，标准输出为空；`canon owner list` 列出 `#1`，会话 `agent:3b9f74d5`，原文“你还没设计火器”
- 同一会话再发一次同样的话 → 收件箱有 `#1`、`#2` 两条
- 环境里有 `CLAUDE_DELEGATE_CHILD=1` → 退出码 0，收件箱不变
- 启动方设了 `CANON_SUBAGENT=w1` → 退出码 0，收件箱不变
- hook 输入带 `"agent_id":"a5c068b0823e1706c"` → 退出码 0，收件箱不变
- `prompt` 是 `"   "` → 退出码 0，收件箱不变
- 标准输入是 `not json` → 退出码 0，标准输出为空，标准错误一行以 `canon owner record:` 开头、以 `this message was not recorded` 结尾，收件箱不变
- 没有 `session_id` → 同上，退出码 0
- `cwd` 是 git 仓库外的目录 → 同上，退出码 0
- 记下之后 `git status` → 仓库里没有任何文件变化
- `canon owner record`（不带 `--hook`）→ 退出码 2
