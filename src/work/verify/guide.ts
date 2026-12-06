import type { GuideLine, GuideTopic } from "../../invocation/guide.ts";

/** This domain's lines of the workflow guide `canon brief` prints (BR-2090) and its topics `canon guide <topic>` prints (BR-2654); src/invocation/guide.ts puts them in order. */
export const verifyGuide: readonly GuideLine[] = [
  {
    rank: 70,
    // reason: a project whose reviewer refuses previews sets review_preview: false, and no session should run one (BR-2358, #307)
    text: (p) =>
      p.reviewPreview
        ? `Before landing run canon work test, and canon work review once if rules or decisions changed: canon guide test.`
        : `Before landing run canon work test: canon guide test. This project turned preview reviews off (review_preview: false); the rule review after landing runs as usual.`,
  },
];

export const verifyTopics: readonly GuideTopic[] = [
  { name: "test", when: `before landing, or when deciding which tests to run and whether to run the rule review`, text: (p) => `canon work test runs only the test files related to your change (changed tests, tests test_select_command picks, tests naming a rule you touched), one file per run, says why it picked each, runs the project's typecheck_command first and canon check last, and fails on either; --all runs every test file. The floor runs the full suite when landing.

When this clone's local.yaml declares remote_hosts, heavy steps hand shards to those hosts with the slots canon works out at each check; canon machine remote lists each host's last CPUs, load and slots, and the main session sets a host's slots (--slots <n>), stops using it (--off) or goes back (--auto), optionally --for <30m|4h|2d>.

${p.reviewPreview ? "canon work review is the post-land rule review on your current text, one model call; not after every small edit." : "This project turned preview reviews off (review_preview: false): do not run canon work review; the rule review after landing runs as usual."}` },
];
