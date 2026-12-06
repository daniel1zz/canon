<!-- 领域：work/verify。business：重活分到别的机器。links：BR-NEW1、BR-2689、BR-2022、BR-2045、D-NEW（本变更的决策）。代码和测试里的占位编号是 BR-NEW2。 -->
---
title: "canon heavy run 在远程执行时把 worktree 当前的代码树按内容同步到那台、每棵新树跑一次 remote_prepare，跑完取回 --bring 点名的产出；远程只留最近的几棵树"
business: 重活分到别的机器
---

## 规则

**代码树**：远程执行（BR-NEW1）用的是这个 worktree 此刻的代码树：已跟踪和新建的文件，包括没提交的改动，不含 git 忽略的文件和 `.git`。canon 通过索引的一份拷贝算出它的 git 树哈希，不动真正的索引。远程主机上树放在 `~/.cache/canon/heavy/trees/<树哈希>`；那里已经有准备好的同一棵树时不再传，否则把树打成 tar 经 ssh 传过去、在那个目录里解开，标准错误输出一行 `canon heavy run: sending the tree <哈希前 12 位> to <host>[ and running remote_prepare there]`，事件表记 `heavy.remote.tree`（详情含主机、树和 `remote_prepare`）。同一棵树同时只有一个 canon 进程在解开和准备，其余等它（树旁的锁目录，持锁进程不在了锁作废）。

**`remote_prepare`**：`canon/config.yaml` 里可选的字符串，默认不写。写了时，每棵新树解开后在树的根目录用 `sh -c` 跑一次，标准输入是空的，输出都转到本机的标准错误；退出码不是 0 时这棵树被删掉、这次远程执行算准备失败（BR-NEW1 的远程失败），信息含 `canon: remote_prepare exited <退出码>`，下一次再从头传和准备。不写时新树不做准备。它在代码树里，所以改了它就是一棵新树。不是字符串 → 配置错误，退出码 2（BR-2045）。canon 不内置任何工具的知识：装依赖、导入资源这类准备都写在这里。

**运行**：在那棵树里、和本机当前目录相对位置一样的目录下用 `sh -c` 运行命令（每个参数加引号，和本机执行时同一个命令），环境里有 `CANON_HEAVY_STEP=1`。开始前删掉树里 `--bring` 匹配到、但不是同步过去的文件，所以取回的一定是这一次跑出来的；同步过去的文件不删。

**`--bring <路径>`**：可以写多次，每个是相对 worktree 根目录的路径或 shell 通配模式（`out/*.png`）；绝对路径、以 `-` 开头、含 `..` 一段或含换行 → 用法错误，退出码 2。不写 `--host` 或写 `--host local` 时给了 `--bring` → 用法错误，退出码 2（本机执行的产出本来就在本机）。`auto` 选了本机时 `--bring` 不起作用。命令在远程结束后（不管退出码），canon 把每个模式在树里匹配到的文件和目录打包取回，解到本机 worktree 的同一位置，覆盖同名文件，标准错误输出一行 `canon heavy run: brought <模式…> back from <host> (<字节数> bytes)`。

- 有模式一个都没匹配到 → 什么都不取回，标准错误写 `canon heavy run: on <host> nothing matched "<模式>"…`；命令退出码是 0 时 canon 以 1 结束，不是 0 时保留命令的退出码。
- 取回时 ssh 或本机解包失败 → 写明原因；命令退出码是 0 时退出码 4，不是 0 时保留命令的退出码。

**清理**：每次在一台主机上准备新树之后，删掉那台上的旧树：按最后使用时间保留最近 5 棵和最近一小时用过的（每次运行都会更新使用时间），正在被运行或准备的树不删；没准备完的目录超过一小时也删掉。

依据：D-NEW。

## 例子

- 同一个 worktree 连跑两次 `canon heavy run --host macbook -- make` → 第一次有 `sending the tree` 一行，`remote_prepare` 跑一次；第二次没有，`remote_prepare` 不再跑
- 之后改了一个文件、没提交 → 第三次是新树，再传一次、再准备一次，命令看得到改动
- `.gitignore` 写了 `secret.txt` → 远程树里没有 `secret.txt`，也没有 `.git`
- `remote_prepare: "bun install --frozen-lockfile"`，在 macbook 上失败退出 3 → `--host macbook` 退出码 4，信息含 `canon: remote_prepare exited 3`，命令没跑，树被删掉；`--host auto` 改在本机跑
- `--bring 'out/*.txt' --bring log.txt`，命令写了 `out/r.txt` 和 `log.txt`，本机原来有 `out/r.txt` → 两个都取回，本机的 `out/r.txt` 被覆盖
- 同一棵树再跑一次 `--bring out/r.txt -- true`（这次不写产出）→ 上一次留在远程的 `out/r.txt` 已经在运行前删掉，什么都没取回，退出码 1
- 命令退出 4、`--bring nothing` 没匹配到 → 退出码 4
- `--bring /etc/passwd`、`--bring ../up`、`--bring=-x` → 退出码 2；`canon heavy run --bring out -- true` → 退出码 2
- 远程有 6 棵三个多小时前用过的树和 1 棵 10 分钟前用过的，再准备一棵新树 → 留下新树、10 分钟前那棵和最近的 3 棵旧树；一个两小时前没准备完的目录被删掉
