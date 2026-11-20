# Mode: quality

Turn "make it good" into **quality standards (Q-n)** that a judge can rule pass or fail, one product aspect at a time, each resting on what comparable products actually do and what their users actually say. A standard nobody can judge, or one without a source, is a wish.

Run it when a project starts, when a new kind of surface appears (first audio, first UI, a new platform), and when the owner or a playtest finds a problem no Q-n covers.

## 1. Name the product type and its aspects

1. Say what the product is in one line (for example "top-down 2D pixel action game, single player, Steam" or "CLI tool used by AI sessions").
2. List the **aspects** users of this type judge it on. Derive them from user reviews of 3 or more comparable products (Steam reviews, app store reviews, issue trackers, forum threads): group what reviewers praise and complain about. For a game this usually yields gameplay loop, combat feel, art, audio and music, story, UI, onboarding, performance; for a CLI tool: error messages, first successful use, consistency, speed, docs. Keep an aspect only if reviews of this type mention it.
3. Write the aspects into `canon/quality/README.md`. An aspect the owner rules out or defers is written there with the owner's words or the `canon human` question that decided it; it is never silently dropped.

## 2. Pick benchmarks per aspect

Each aspect gets its own 1–3 benchmarks: the product reviewers hold up as the best at that aspect within this type, and the closest analogue to ours. They may differ per aspect (audio from one game, art from another, UI from a third). State each pick and why.

## 3. Observe and measure, never summarise

The evidence tiers of section 3 apply; for quality, only B1 (hands-on, recorded) and B3 (the product's own videos and screenshots) can produce a standard. Reviews (B4) tell you **which** aspect matters and **what** users hate; they never give the number.

Per aspect, record what a judge could check again:

| Aspect kind | Record |
|---|---|
| Visual (art, UI, effects) | screenshots or frames at a fixed resolution; measured sizes, proportions, palette, light direction, layering; side by side with ours |
| Feel (controls, combat, timing) | frame-by-frame recordings at 60 fps; input-to-feedback delay, hit-stop frames, knockback distance, recovery frames |
| Audio | per event: is there a sound, its length, layering, variation between plays, loudness relative to music, what plays on success vs failure |
| Pacing and content | session length, time to the first meaningful choice, how often new mechanics appear |
| Onboarding and clarity | what a first-time user must do before the first success, where reviewers say they got lost |
| Text (story, errors, docs) | sample passages; length, voice, what they let the user do next |

Write numbers or one-sentence pass/fail descriptions, with the file (recording, screenshot) they come from. "Feels responsive" is not an observation; "hit feedback within 3 frames, 4 frames of hit-stop on heavy attacks" is.

## 4. Add the owner's intent

Ask the owner, per aspect, where the product should sit relative to the benchmarks (match, exceed, deliberately differ) with `canon human ask`, citing the note. Their answer can raise, lower or replace a threshold; it is recorded with the Q-n.

## 5. Write the standards

For each aspect, one Q-n per thing a judge can rule on (`canon quality new`). Each carries:

- the aspect;
- its source: the benchmark and the observation file, plus the review that shows users care;
- the threshold: one sentence a judge can rule pass or fail on, with the number where there is one;
- who judges: `test` when a test can decide it, `agent` when an independent agent can observe it from the real entry point (recordings, screenshots, a fresh session using the CLI), `owner` only for what needs human taste (fun, whether it is worth sharing);
- what it covers: the domains or paths whose changes can affect it.

A Q-n written by a session is `draft`: in force, shown as not yet confirmed. The owner confirms or edits it.

## 6. Account for every conclusion

The research note ends with `## 结论`. Every list item there ends with where it went: `（→ Q-3）`, `（→ BR-120）`, `（→ D-40）`, `（→ F-2）`, `（不采用：<why>）` or `（待负责人：#<question>）`. A conclusion with no marker has not landed anywhere, and canon lists it as unaccounted. This is what keeps a finding such as "users hate not being able to undo a purchase" from being read once and forgotten.

## Exit checks

- Every aspect in the README has at least one Q-n or the owner's ruling.
- Every Q-n names a benchmark and an observation file, not only a review.
- Every threshold can be ruled pass or fail by its named judge without asking anyone what was meant.
- Every item under `## 结论` has a marker.
