---
name: brainstorming
description: "You MUST use this before any creative work - creating features, building components, adding functionality, modifying behavior, or planning new Obsidian plugin behavior."
---

# Brainstorming

If the request and repository already settle every consequential choice,
do the work and explain what changed. Otherwise clarify the missing
decision before building.

## Obsidian Context

Build on this repo's TypeScript, esbuild, pnpm, and established Obsidian
patterns. The platform is already Obsidian; do not make the user choose a
language or platform again. Ask about a library only when the choice changes
the feature or constraints. Verify version-sensitive APIs through
superpowers:source-driven-development.

For the behavior being designed, establish only the relevant constraints:
vault reads and writes (including Markdown preservation), settings/data
compatibility, command IDs, listener cleanup with `this.register*`, mobile
support and `minAppVersion`, offline defaults, and explicit opt-in for any
external service. Contract changes use superpowers:deprecation-and-migration.
Follow the existing manifest and conventions unless the user authorizes a
change. Never silently add a network service or raise the minimum version.

If the request already provides intent and constraints, reflect them briefly
and ask only about a consequential gap. An instruction to investigate this
repo or supplied links already authorizes that recon. Preserve earlier
answers and authorization instead of restarting the conversation.

## When something is missing

Use the request and project first. Reflect what you understand in a sentence
the user can correct. Ask one question about a decision that would change
the result. Leave out questions the repo or the conversation already answers.

- If the user asked to brainstorm, wait for their answer before proposing a design.
- If this skill started automatically, include a concrete proposal they can
  approve or correct in the same reply. Name any assumptions you made.
- If the user asks you to skip discovery, state consequential defaults and
  proceed through the normal workflow.

For example, if a command edits notes and the scope is unclear, propose
limiting it to the active note and ask which notes it should change.
Keep the question in the user's vocabulary. Offer alternatives when the
choice helps them decide.

**Think wide privately.** Before you propose anything, come up with
several ideas and drop the weak ones, including any that fight what
they've told you about why. Show the comparison only when it helps them
decide.

**Visual decisions.** Offer the visual companion below when a mockup
would help the user choose a layout or compare interactions.

**Prototypes.** If the user agrees to a throwaway spike, use it to answer
a specific question. Bring the result back to the conversation. Confirm
the design before turning the prototype into production code.

## Size the Work

Once you understand what they want, pick a size and say it in plain
words. They can override it.

| Size | The full description | Then |
|------|----------------------|------|
| A quick, clear task | the request itself, with no consequential gaps | do it |
| A small change | show the complete proposed edits in chat | on approval, implement and verify without a separate spec or plan |
| A project with a written design | a written design document | a full plan (for software: superpowers:writing-plans) |

If it grows mid-task, stop, say so, and step up a size.

If this is really several independent projects, say so, agree on an
order, and brainstorm them one at a time.

## The Written Design

For a project, write a plain document a talented builder in the domain
could plan from without going back to your human partner. Cover:

- intent and the why
- goals, non-goals, anti-goals
- constraints
- the parts of the how they decided, as they decided them
- what's left to the builder

**Where it goes:** in a software repo,
`docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`, local only.
`docs/` is gitignored: never commit or force-add specs, plans, or notes.
In worktrees, pass main-checkout documents by absolute path; do not copy
or symlink them into another checkout.
Otherwise, ask. Your human partner's preferences override both.

**Builder check:** when delegation is available and permitted, dispatch a fresh subagent with
`builder-check-prompt.md` in this directory. When you tell your human
partner you're writing it up, say you will check it before handing it over
and may come back once with a few questions. Mention an independent reviewer
only when one will actually read it. Don't hand over the document
until the check is back. Sort what the builder asks into three piles:

- **Answered already** by the conversation or the project: put the answer
  in the document.
- **Minor:** a sensible builder could settle it without changing what gets
  built. Settle it yourself and mark it in the document as your call.
- **Theirs:** only your human partner can answer it, and the answer changes
  what gets built.

Bring the "theirs" pile in one message, most important first. Update the
document with their answers, then hand it over with a short list of the
calls you made so they can check those while reading. That's the only
round of questions the check produces. When delegation is unavailable or prohibited by the harness/user, read
the document as that builder yourself. Use the actual spawn schema; do not
change machine-level model settings to obtain a reviewer.

<HARD-GATE>
Nothing gets built until your human partner approves the full
description: in chat for a small change, the document for a project.
Building includes writing plugin/tooling code, scaffolding, installing
dependencies, creating projects, and invoking an implementation skill.
Reading and exploring are fine.

Three exceptions. A quick, clear task whose request is already the full
description proceeds directly through the normal workflow. If they opted out of the questions, the skill is done
and the gate goes with it. A spike they said yes to may be built; it
stays labeled throwaway, and keeping what it produced is a new request
that comes back through this gate.

After a project's document is approved, the next step is the plan. For
software, invoke superpowers:writing-plans and no other skill.
</HARD-GATE>

## Handoff

Keep the approved intent and constraints in the written design or chat brief.
A small change proceeds through the normal implementation workflow; a project
hands off to superpowers:writing-plans after written-design approval. Honor an
execution method already given by the user. Completion uses `pnpm run verify`;
UI behavior also needs real Obsidian verification, through the CLI or E2E
where applicable. A throwaway spike is not production evidence.

## Red Flags

| Thought | Reality |
|---------|---------|
| "I need to ask why" | If the goal is clear, state it and focus on the remaining decision. |
| "I'll fill in sensible defaults" | Good. Say them out loud. A default they never heard is one they couldn't reject. |
| "I should explain the process first" | Ask your question. The process shows itself. |
| "They said 'sounds good' to the idea" | Approval covers what you showed them. A description you haven't written isn't approved. |
| "The spike works, I'll keep building on it" | Keeping it is a new request. Back through the gate. |

## Visual Companion

A browser tab for showing mockups, diagrams, and prototypes. It's a
tool, not a mode: accepting it doesn't send every question to the
browser.

Offer it at the first decision a visual would help with. Describe the
proposed layout briefly and ask before starting the server.

> "This might be easier if I show you. Want me to open a browser tab with some mockups?"

If they decline, stay in text and don't offer again unless they raise it.

**Per question, ask: would they understand this better by seeing it?**
Mockups, layouts, diagrams, and side-by-side designs go in the browser.
Requirements, scope, tradeoffs, and conceptual choices stay in text. A
question about a UI topic isn't automatically a visual question.

If they accept, read `visual-companion.md` in this directory before
starting the server.
