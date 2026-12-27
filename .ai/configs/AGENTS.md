# Abyss Documents

An Obsidian plugin for reading and annotating documents. `src/main.ts` connects the
reader and format adapters through `src/document-core/`.

## Before editing

- Activate `using-superpowers` before acting. Dispatched subagents follow their brief.
- For reader controls, styling or adapter capabilities, read [Reader UI](.ai/reader-ui.md)
  and use the version of `ui-sdk` linked in `.ai/skills/`.
- Keep plans and notes in ignored `docs/`. Never commit or force-add it.

## Abyss Tasks MCP

This repository is bound to **Abyss Documents**. For “this task”, always call
`get_active_context`. Ask if the selection isn't `active` in this project or is ambiguous.

- Before substantial work, find or automatically create one task per goal.
  Give it a short, self-contained title. Track major milestones as subtasks.
- Read `taskStatuses` from `find_projects` with `include: ["schema"]`. Use
  `statusSymbol` for custom stages.
- Keep the status in sync with the work. Signal when the user's review is
  needed and update it again when work resumes. Close the task automatically
  once the final changes are pushed and all agreed work is complete.
- Keep descriptions to one phrase clarifying the title or a compact line of
  Markdown links. Link only to web pages or vault notes. Omit if unnecessary.
- Comment briefly on request or for key findings and decisions. For longer
  research, link to an Obsidian note in the comment. Skip routine logs.

## Commands

Use pnpm. See `package.json` for the full list and supported versions.

| Command                | When to use it                                         |
| ---------------------- | ------------------------------------------------------ |
| `pnpm dev`             | Rebuild on save                                        |
| `pnpm build`           | Typecheck and build the production bundle              |
| `pnpm test`            | Run the unit suite                                     |
| `pnpm test:ai`         | Check agent tooling, hooks and setup                   |
| `pnpm run verify:task` | Check lint, styles, types, architecture and unit tests |
| `pnpm run verify`      | Run the full gate before integration                   |

## Conventions

- Keep format-specific logic in adapters. The reader can import document core,
  never the reverse. Neither imports adapters, even for types.
- Derive reader controls from session capabilities and operations.
- Route PDF saves through `DocumentSaveCoordinator` and `PdfWriteBoundary`.
  Test conflicting edits and reopen the saved file to verify the result.
- Use the view's own document and window. Register cleanup with `this.register*`.
- Edit `src/styles/*.css` and regenerate `styles.css` with `pnpm build:styles`.
- Keep the plugin offline by default. Network access requires explicit opt-in and
  disclosure in settings and the README. Never execute remote code or self-update.

## Verify in Obsidian

Use `dev-documents-vault` for UI and write tests. `pnpm dev:vault` replaces
`Documents/` and `.obsidian/plugins/abyss-documents/` in that vault and resets
test settings. Keep personal files out of these directories.

Exercise the change in the running vault. Use the [Obsidian CLI](https://obsidian.md/help/cli#Developer+commands)
to reload `abyss-documents`, inspect the DOM, capture screenshots and check errors.
Run `pnpm test:e2e` for desktop or `pnpm test:e2e:android` for Android.

## Writing and releases

- Use `humanizer` for PR descriptions, release notes and authorized README edits.
  Preserve commands, links and verification limits.
- Release only on request. Keep the ID `abyss-documents`. Use `pnpm run release`
  to update `manifest.json` and `versions.json` and tag the exact version without `v`.

## CodeGraph

Prefer CodeGraph for unfamiliar code, dependencies and cross-module changes.
Use source search for local edits, failed syncs or a missing, stale or wrong index.

At the checkout root (`git rev-parse --show-toplevel`), check for `.codegraph/codegraph.db`.
Use `pnpm run codegraph:setup` to create an index. Run `pnpm exec codegraph sync` before each
query batch and after edits. Pass the absolute root as `codegraph_explore.projectPath`
or run `pnpm exec codegraph explore` there.
