<!-- 领域：work/verify。business：重活分到别的机器。links：BR-2631、BR-2630、BR-2689、BR-2699、BR-2192、BR-2022、BR-NEW2、D-NEW（本变更的决策）、D-187。代码和测试里的占位编号是 BR-NEW1。 -->
---
title: "canon heavy run --host auto 把命令放到此刻空闲最多的机器上跑，本机也算一台；点名主机时只在那台跑；远程执行占那台一个名额，不过负载关"
business: 重活分到别的机器
---

## 规则

**选项**：`canon heavy run [--host auto|local|<host>] [--bring <路径>]… [--] <命令> [参数…]`。`--host`、`--bring` 写在命令前面，也可以写成 `--host=<值>`；`--` 或第一个不是这两个选项的词之后都是命令。不写 `--host` 等于 `local`：按 BR-2631 在本机过负载关后运行，和以前完全一样。`--bring` 只在远程执行时有意义，见 BR-NEW2。

**`--host auto`**：本机文件没声明 `remote_hosts`（BR-2689）时按 `local`，不跑 ssh。声明了时，先按 BR-2689 检查主机（同一进程只检查一次），再比较每台此刻的空闲：本机是 CPU 数减负载关（BR-2630）读到的 5 分钟负载，向下取整，不小于 0，读不到负载时按 0；每台能用的主机是检查定下的数（BR-2689、BR-2699）减去它正在用的名额。空闲最多的那台执行；一样多时本机优先；全都是 0 时本机执行。选了远程主机时在标准错误输出一行 `canon heavy run: on <host> (<空闲> of <数> slots free there; <n> idle CPU(s) here)`。

**`--host <host>`**：`<host>` 必须是 `remote_hosts` 里声明的主机，否则用法错误，退出码 2，信息列出声明了的主机。这台被检查判为用不上（连不上、版本不符、主会话关掉、没有空闲 CPU）时失败，退出码 4，信息写明原因，命令哪里都不跑。名额都在用时等：输出一行 `canon: waiting for a slot on <host>: all <数> in use`，每 2 秒再看一次，空出来就开始；等的时候收到 SIGINT、SIGTERM、SIGHUP，命令不运行，以 128 加信号号结束。

**名额**：远程执行占那台的一个名额，从开始同步到取回产出结束一直占着。名额是 git 公共目录下 `canon/remote/slots/<host>.<i>` 的锁文件，内容是持有它的进程号；进程不在了锁作废、被删掉。正在用的名额是这些锁里进程还活着的个数，这个 clone 的所有 worktree 和 canon 自己的 `scripts/test.sh` 共用（C-831）。一台的名额用满时 `auto` 不再往那台放：挑下一台，都满了就在本机执行。

**负载关**：只在本机执行时过（BR-2630）；远程执行不过关，不进本机的负载队列。

**执行**：远程执行怎样同步代码树、准备、运行和取回产出见 BR-NEW2。命令的标准输入、标准输出和标准错误接回本机，退出码原样带回。收到 SIGINT、SIGTERM、SIGHUP 时，canon 另开一次 ssh 结束那台上这条命令的整个进程组，再结束本机的 ssh，以 128 加信号号结束。

**远程失败**：命令开始之前的失败（ssh 连不上、同步、`remote_prepare` 失败）：`auto` 时改在本机执行（照常过负载关），标准错误写一行 `canon heavy run: running here instead: <host>: <原因>`，事件表记 `heavy.remote.fallback`（详情含主机和原因）；点名主机时失败，退出码 4，命令不运行。命令开始以后连接断了、没带回退出码：不重跑，退出码 4，写明连接在命令结束前断了。

**看得到**：命令在远程开始时事件表记 `heavy.remote.start`（主题是这个 worktree 认领的编号，没有认领时为空；详情含主机、命令、树、`canon` 进程号和 worktree），结束时记 `heavy.remote.end`（详情含毫秒数和退出码；连接断了时写原因，被信号停下时写信号）。`canon machine remote` 的列表和 `canon work status` 的远程主机一节（BR-2699、BR-2192）在每台主机那一行末尾加 `; running <编号或 unclaimed> for <秒数> s: <命令>`，列出最近一天里开始了、没有结束、`canon` 进程还在的远程执行；`--json` 每台多一个 `running` 列表（`subject`、`command`、`started_at`、`seconds`）。

依据：D-NEW、D-187。

## 例子

- `remote_hosts: [{host: macbook}, {host: studio2}]`，本机 8 个 CPU、负载 7.0；macbook 8 个 CPU、负载 2.0；studio2 4 个 CPU、负载 0 → `canon heavy run --host auto -- sh -c 'make; exit 5'` 在 macbook 上跑，标准错误有 `canon heavy run: on macbook (6 of 6 slots free there; 1 idle CPU(s) here)`，退出码 5，事件表有 `heavy.remote.start` 和带 `code: 5` 的 `heavy.remote.end`
- 本机负载 1.0、macbook 负载 6.0 → 本机执行，只有 BR-2689 的一次检查，不传树
- 本机空闲 3、macbook 空闲 3 → 本机执行
- 不写 `--host`，或 `--host local` → 和以前一样在本机过负载关后执行
- 没声明 `remote_hosts`，`--host auto` → 本机执行，不跑 ssh
- macbook 写了 `slots: 1`，它的名额被一个活着的进程占着 → `auto` 去 studio2；studio2 也占满 → 本机执行；占 macbook 名额的进程已经不在 → 去 macbook
- `--host macbook`，名额都在用 → 输出 `canon: waiting for a slot on macbook: all 1 in use`，名额空出来后执行
- `--host flakybox`，检查通过但之后连不上 → 退出码 4，命令不运行；`--host auto` → `canon heavy run: running here instead: flakybox: ssh exited 255: …`，在本机执行，记 `heavy.remote.fallback`
- `--host downbox`，检查时连不上 → 退出码 4，信息含 `downbox is not usable: ssh exited 255`
- `--host studio9`，`remote_hosts` 没有它 → 退出码 2，信息含 `studio9 is not in remote_hosts (…)`
- 命令在 macbook 上跑着时 `canon machine remote` → macbook 那行末尾 `; running C-9 for 12 s: 'sh' '-c' 'make'`；跑完之后不再列出
- 命令在 macbook 上跑着时 canon 收到 SIGTERM → macbook 上的命令和它启动的进程被结束，退出码 143，`heavy.remote.end` 记 `signal: SIGTERM`
