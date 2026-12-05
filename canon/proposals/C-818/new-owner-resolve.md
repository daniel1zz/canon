---
title: canon owner resolve 把负责人消息指向一项 canon 核对过存在的工作，或写明不是要求；目标不存在、理由为空、已处理过都拒绝
status: active
business: 负责人消息
---

<!-- 提议的新规则（C-818）：领域 work/humans，业务“负责人消息”；测试里暂用 BR-OWNER-RESOLVE 指它 -->

## 规则

`canon owner resolve <n…> --to <目标>` 把收件箱里一条或多条未处理的负责人消息（BR-OWNER-RECORD）指向同一个目标（D-178）。`<n>` 写成 `3` 或 `#3`，同一个编号写两次只算一次。`<目标>` 是下面之一（字母大小写不论）：

- `C-n`：这个变更在 main 上，或者在它自己的变更分支（`change/C-n`、`change/C-n-*`）上；
- `D-n`、`BR-n`：这份决策或规则在 main 上，或者在任何一个本地变更分支（`change/*`）上，而且种类对得上（`D-n` 是决策，`BR-n` 是规则）；
- `#n`：`gh issue view <n>` 查得到这个 issue（开着或关了都算），和 `canon issues`（BR-2170）一样用这个 checkout 解析出的仓库；
- `none:<理由>`：不是要求（闲聊、批准、回答、定时任务注入的提示等），理由去掉首尾空白后不能为空。

成功时每条消息记下目标（`none:` 的记下理由）、处理的时间和执行者，不再是未处理；事件表记一条 `owner.resolve`（消息编号、目标）；每条输出一行 `#<n> → <目标>`，退出码 0。

一次调用要么全部处理，要么一条都不处理：有任何一项被拒时什么都不改、不记事件。按下面的顺序检查，第一项不过就拒绝：

1. 用法错误 → 退出码 2：没给编号、编号不是正整数、没有 `--to`、`<目标>` 不是上面几种写法、`none:` 后面的理由为空。
2. 编号在收件箱里没有 → 退出码 3，写明哪些编号。
3. 消息已经处理过 → 退出码 5，写明它现在指向的目标、处理的时间和执行者。已处理的消息不能改目标：处理结果是会话当时说“已交给 canon”的凭据，改掉就无从核对；指错的只能在新目标那边写明。
4. 目标不存在 → 退出码 3，写明是哪一个目标、在哪里找过（`C-n`、`D-n`、`BR-n` 写 main 和变更分支；`#n` 写 gh 的回答）。
5. 查 `#n` 时 `gh` 不在 PATH 上 → 退出码 4，写明 `gh (the GitHub CLI) is not installed or not on PATH`、去哪里装、要运行 `gh auth login`；`gh` 因查不到以外的原因失败（没登录、没有 GitHub 远端、网络）→ 退出码 4，带上 gh 的错误信息。只有 gh 回答查不到这个编号（`Could not resolve to an issue`）才算目标不存在（第 4 项）。

谁都可以运行（主会话、worker、人）；收件箱不按会话分，任何会话都能处理别的会话记下的消息。

## 例子

- main 上有 `C-12`，`canon owner resolve 1 --to C-12` → 退出码 0，输出 `#1 → C-12`；`canon owner list` 不再列 #1；事件表多一条 `owner.resolve`
- `C-40` 只在分支 `change/C-40` 上 → `--to C-40` 退出码 0
- `D-9` 只在别的变更的分支 `change/C-41` 上 → `--to D-9` 退出码 0
- main 和任何变更分支上都没有 `C-99` → `canon owner resolve 1 --to C-99` 退出码 3，写明 `C-99`，#1 仍未处理
- `--to BR-12` 而 `BR-12` 不存在 → 退出码 3
- `canon owner resolve 2 3 --to "none: 闲聊"` → 退出码 0，两行输出，#2、#3 都已处理
- `canon owner resolve 2 3 --to C-12`，#3 已经处理过 → 退出码 5，#2 也不处理
- `--to "none:"`、`--to "none:   "` → 退出码 2，什么都不改
- `--to X-1`、`--to 12` → 退出码 2
- `canon owner resolve 0 --to C-12`、`canon owner resolve abc --to C-12` → 退出码 2
- 收件箱没有 #99 → `canon owner resolve 99 --to C-12` 退出码 3
- #3 已经指向 C-12，再 `canon owner resolve 3 --to C-13` → 退出码 5，写明它指向 C-12，不改
- `gh issue view 313` 成功 → `--to #313` 退出码 0，输出 `#1 → #313`
- gh 回答 `Could not resolve to an issue or pull request with the number of 999` → `--to #999` 退出码 3，写明 `#999` 和 gh 的回答
- PATH 上没有 gh → `--to #313` 退出码 4，提示含 `not installed or not on PATH`，什么都不改
- gh 以 1 退出、报 `gh auth login` → 退出码 4，带上 gh 的信息
