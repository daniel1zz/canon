---
name: canon-product
description: "Use when deciding what to build or whether a feature is worth it: benchmark teardown, features from evidenced needs, cheapest kill experiments, story maps, quality bars (Q-n). Triggers: 'what should we build', 'is this worth building', 'what do competitors have', '该做什么功能', '对标', '竞品功能拆解', '质量标准'. NOT for architecture, UI variants or a PRD."
---

# Product (canon)

Two failures dominate AI product work: the feature list is whatever someone thought of, and "validated" means "reasoned about". This skill replaces recall with observation and plans with results.

In canon, humans set direction and AI sessions do the rest. So this skill **gathers and grades evidence, derives the options, and runs what an AI can run**; the choice of direction goes to the humans with that evidence attached.

## 1. Pick the mode

| Mode | Question | Read |
|------|----------|------|
| `benchmark` | What already ships, and what does nobody serve? | `references/benchmark.md` |
| `opportunity` | Which needs, and which solutions, follow from one outcome? | `references/opportunity.md` |
| `validate` | Is the problem worth solving, and does the solution work? | `references/validate.md` |
| `decompose` | What exactly does the validated solution consist of? | `references/decompose.md` |
| `quality` | What does good look like for each aspect of this product type, judged how? | `references/quality.md` |

Usual order for a new bet: benchmark → opportunity → validate → decompose. Read only the file of the mode you run.

A new project also runs `quality` once at the start, and again when a new kind of surface appears or a problem turns up that no quality standard covers. Features without a quality bar get built correct but not good.

- Do not jump from opportunity to rules with untested solutions: every carried behaviour is then marked `unvalidated` (section 5).
- Decompose is required when the change **adds a step** to the user's journey; it may be skipped for a change to a single existing step.

## 2. Before starting

1. `canon search <topic>` and `canon context <domain>`: earlier notes, decisions and rules on the same question. Build on them as canon-design section 2 step 2 says. A benchmark older than about two quarters is re-run, not trusted.
2. Name the **one** outcome this work serves (a metric with a baseline and a target). If nobody has stated one, that is a direction question: `canon human ask`.

## 3. The evidence ladder (all modes)

Every claim about users or demand carries its tier.

| Tier | Evidence | Weight |
|------|----------|--------|
| **E1** | Observed behaviour: you watched them struggle, or instrumented data shows it | Strongest |
| **E2** | Money spent: they already pay for a partial solution or a competitor | Strong |
| **E3** | Time invested: they built a spreadsheet, script or manual process to cope | Strong |
| **E4** | Past-behaviour quotes: interview answers about what they actually did | Moderate |
| **E5** | Public complaints with specifics: support tickets, issues, forum and review posts | Moderate |
| **E6** | Stated intent: survey answers, "I would definitely use that" | Near zero; never sufficient alone |

- **Model recall is E6.** It may generate candidates to verify; it is never a source.
- **A subagent playing the user is E6.** Never simulate users and count the answers as evidence, least of all for willingness to pay.
- **Enthusiasm is not evidence.** The only future-tense signal that counts is backed by an irreversible commitment (prepayment, a signed pilot, real data uploaded).
- **Warm sources are discounted one full tier.** Friends, teammates and existing champions want to be encouraging.

## 4. What an AI session can run, and what it cannot

| Can run now | Needs a human (ask, do not fake) |
|-------------|-----------------------------------|
| Teardowns of live products, docs, changelogs, pricing pages (a browser via `agent-browser`, or fetched docs) | Interviews with real users |
| Mining data the project already has: analytics, logs, support tickets, GitHub issues | Fake doors or A/B tests on real traffic |
| Engineering spikes in a worktree | Anything that spends money or contacts customers |
| Prototypes (`canon-prototype`) driven against stated tasks | Usability sessions with target users |

What cannot be run is marked `unvalidated` with the reason. If the missing experiment is what the decision hinges on, running it is one of the question's options ("run X before deciding"; section 5 item 2).

## 5. Record the result

1. **Research → a note.** `canon note new --title "<topic> 的<对标/机会树/验证/故事地图>"`, then edit the file. Language: canon-rules section 6 step 2. It holds the matrix, tree, ledger or map, every claim with its tier and source, failed and not-run experiments next to passing ones, and the rejected branches with the reason and what evidence would reopen each. It does not hold a version's slice of the map (item 5).
   Every research note ends with `## 结论`; each item there says where it went (a Q-n, rule, decision or feature id, `不采用` with the reason, or `待负责人` with the question id), as `references/quality.md` section 6 shows. A conclusion with no destination was only used for the judgement of the day.
2. **Direction → `canon human ask`.** Which outcome to pursue and which branch to bet on is the humans' call:
   ```
   canon human ask "<问题，一句话>" --option "<推荐>,<备选>,<不推荐>" --change C-n
   ```
   The question cites the note id and states the recommendation, the strongest evidence for and against each option, and what stays `unvalidated`.
3. **Real choices the humans have delegated** (which of two validated solutions to build first, when the outcome is already set) → a decision (canon-design section 4).
4. **Behaviour → rules**, through canon-rules and the normal change flow, once the direction is answered (authorship: canon-rules section 0): each above-the-line story-map row the product commits to becomes a rule. A rule resting on an `unvalidated` row says so in its body.
5. **A version's slice → a release document.** When the map is cut into versions, `canon release new --title "<version>"` makes the document: the slice goes in its 故事地图切片 section, next to the version's goal, users, scope, what it leaves out and success criteria (each one a list item opening with its id, `- S1 …`; explanations go outside the list). The rules from that slice carry `release: R-n` in their front matter, so `canon release status` shows how far the version is (`canon feature status F-n` for one of its features).
6. **A quality bar → a quality standard.** When the research yields how good an aspect must be (benchmarks, thresholds users notice), `canon quality new --title "<standard>" --aspect <aspect> --judge test|agent|owner`, then fill its 门槛 and 来源; `canon quality status` shows the aspects still uncovered.
7. **A feature the evidence kills → drop it**, never leave it open: `canon feature drop F-n`; landing the drop needs the owner's answer, so ask with the evidence in the note.

## Exit checks (every mode)

Before reporting, check the result against sections 3 and 5.
