import type { GuideLine, GuideTopic } from "../../invocation/guide.ts";

/** This domain's lines of the workflow guide `canon brief` prints (BR-2090) and its topics `canon guide <topic>` prints (BR-2654); src/invocation/guide.ts puts them in order. */
export const humanGuide: readonly GuideLine[] = [
  { rank: 110, text: `Ask the human only about direction, choices left to them, spending money (paid APIs, cloud resources), irreversible actions on shared things (publishing, deleting remote data, pushing to someone else's repository), or credentials and second factors; wait for them on nothing else. Ask with the question tool and record their answer as canon guide human says. Never answer for them. What the owner says in the conversation is recorded; point each message at tracked work as canon guide owner says.` },
];

export const humanTopics: readonly GuideTopic[] = [
  { name: "owner", when: `the owner asked for something in the conversation, or you are told the inbox has unresolved owner messages`, text: `Each message the owner sends in a main session is recorded in canon's owner inbox (D-178); canon owner list shows the ones not yet resolved (--full for the whole text). Point each at the tracked work that carries it, which canon checks exists: canon owner resolve <n…> --to C-n|D-n|BR-n (on main or a change branch) or --to #n (an issue gh finds); create the change, issue, decision or rule first when there is none. A message that asks for nothing (chat, an approval, an answer, a scheduled prompt) gets --to none:"<why>". A resolved message keeps its target.` },
  { name: "human", when: `asking the human a question and recording their answer`, text: `The question tool is AskUserQuestion in Claude Code, request_user_input in Codex, or the client's own. Use question #n's text word for word as the question. Then, in the same session, record their exact words (the option picked or what they typed): canon human answer <n> <answer> --relayed "<their words>"; canon checks them against what the question tool recorded.` },
];
