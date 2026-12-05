# C-818 的领域选择和文档改动提议

## 领域：放进 work/humans，不新建 work/owner-inbox

按业务能力选：work/humans 管的是“人的话怎么进 canon、哪些还在等处理”。待答问题是 canon 问人、等人回答；负责人消息是人主动说、等会话把它落到被跟踪的工作上。两者用同一套词（负责人、原话、转述，D-6、D-47），同一张协调库、同一个 `canon human` 附近的命令面，D-178 方案 3 后果第 3 步还要把 `canon human answer` 的回答也放进收件箱，两边会互相引用。单独建 work/owner-inbox 只有 3 条规则，还要按 D-98 另写一份点名它的决策；放进 work/humans 只在 README 加一项业务。

代码：`src/work/humans/inbox.ts`（存储、记录、处理、列表）、`src/work/humans/inbox-commands.ts`（`canon owner` 命令组），表 `owner_messages` 在协调数据库（`src/work/db.ts`）。

## 1. canon/rules/work/humans/README.md 的 `## 业务` 加一项

在“提问工具的佐证”后面加：

```
- **负责人消息**：负责人在主会话里直接说的话，从 hook 自动记下，到会话把它指向一项 canon 核对过存在的工作或写明不是要求；哪些还没处理。
```

`## 术语` 加：

```
- **收件箱（owner inbox）**：本机协调库里记下的负责人消息；未处理的是还没有用 `canon owner resolve` 指向目标的那些。
```

## 2. canon/changes/C-818.md 的 `## 要改什么` 末条改成

```
- 领域：放进 `work/humans`（新业务“负责人消息”），不新建子领域：待答问题和负责人消息都是“人的话怎么进 canon、哪些还在等处理”，用同一套词，D-178 第 3 步还要把 `canon human answer` 的回答放进收件箱。
```

`rules:` 写上四条新规则的编号和 BR-2022。

## 3. canon/architecture.md

- 上下文“使用者”一条：去掉“（实现之前只靠会话自己记）”，改成“UserPromptSubmit hook 把它记进本机协调库的收件箱，`canon owner resolve` 处理（D-178）”。
- “代码”一行 `src/work/humans（留给人的问题）` 改成 `src/work/humans（留给人的问题；负责人消息的收件箱 inbox.ts，协调数据库的 owner_messages 表，D-178）`。
- “装进项目的 hook、skill 和 git 守卫”的职责里，在“提问工具之后记录回答；”后面加“负责人在主会话里每发一条消息时把它记进收件箱（`canon owner record --hook`，UserPromptSubmit，只写标准错误，不挡消息，D-178）；”。

## 4. 新规则的编号

测试暂用 `BR-OWNER-INSTALL`、`BR-OWNER-RECORD`、`BR-OWNER-RESOLVE`、`BR-OWNER-LIST` 指四条新规则（文件 new-owner-*.md），BR-2022 的提议里也用 `BR-OWNER-RESOLVE`。分配编号后把这四个占位换成真编号（规则正文、BR-2022、测试名和代码里的 `// reason:`）。
