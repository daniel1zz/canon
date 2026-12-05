---
id: C-559
title: "D-122: a split rule review carries named documents in full only as far
  as they fit (amends D-119)"
status: done
rules:
  - BR-2488
passes:
  BR-2359: acee1e5f63082bf0 test
  BR-2488: 85a0e6c2ad233a17 test
---

## 为什么

C-558（#229，BR-2488）改了 D-119 承诺的“每次调用都带被点名文档的全文、超出就拒绝”，但没有写决策去修改 D-119。合入后的评审因此记下了 #67–#70：BR-2488、BR-2359 和 D-119 在同一输入下给出相反的结果。

## 要改什么

新决策 D-122 修改 D-119，并列出被否决的方案；BR-2359 和 BR-2488 都写明 D-122；BR-2488 指向 D-122；D-119 后果里那一行就地写明 D-122 改了什么。行为不变。

架构总览里“拆成几次调用时每次都带…全文”那句补上放不下时只列一行。

## 陷阱和假设

无。

## 教训

- 一个变更改了某个已接受决策承诺的行为，就要同一个变更里写决策去修改它（`amends:`）；这次漏了，是合入后的评审抓到的 → 合入后规则评审的 `contradiction` 标准（BR-2367）
