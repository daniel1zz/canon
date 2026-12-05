---
title: canon owner list 列出还没处理的负责人消息，最早的在前
status: active
business: 负责人消息
---

<!-- 提议的新规则（C-818）：领域 work/humans，业务“负责人消息”；测试里暂用 BR-OWNER-LIST 指它 -->

## 规则

`canon owner list` 只读，列出收件箱里还没处理的负责人消息（BR-OWNER-RECORD），按编号从小到大（最早的在前），每条一行：

`#<n>  <记下的时间>  agent:<会话前 8 位>  <原文前一段>`

- 原文前一段：换行和连续空白合成一个空格，取前 120 个字符；被截断时末尾加 `…`。带 `--full` 时每条的原文完整地另起几行输出，每行缩进 4 个空格，不截断。
- 有未处理的消息时，最后一行是 `<k> unresolved; point each at tracked work: canon owner resolve <n…> --to C-n|#n|D-n|BR-n|none:"<reason>"`。
- 一条都没有时只输出 `(no unresolved owner messages)`。
- 带 `--all` 时已处理的消息也列出，按同样的顺序，行尾加 ` → <目标>`（`none:` 的写 `→ none: <理由>`），最后一行照样只数未处理的。

退出码 0；协调数据库打不开 → 退出码 4。

## 例子

- 收件箱有未处理的 #1“你还没设计火器”和已处理的 #2 → `canon owner list` 输出 #1 一行和 `1 unresolved; point each at tracked work: canon owner resolve ...`，不列 #2
- 同上 `canon owner list --all` → #1 一行，#2 一行行尾 ` → C-12`，最后一行仍是 `1 unresolved; ...`
- 一条 200 个字符的原文 → 行里是前 120 个字符加 `…`；`--full` 时完整原文在下一行起、缩进 4 个空格
- 原文“第一行\n第二行” → 行里是 `第一行 第二行`
- 收件箱是空的，或全都处理过 → 输出 `(no unresolved owner messages)`，退出码 0
