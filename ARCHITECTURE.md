# Sync architecture

Forge treats a Markdown card's `^af-...` marker as its identity. The parser
produces authored cards and source ranges. Embed preparation makes copies for
Anki rendering, leaving authored text intact. The two forms are kept separately
in sync state because an unchanged embed should not count as a local edit.

## File sync

1. Read and validate the Markdown note (`parser.ts`). Reconcile existing Forge
   keys with Anki, then review and apply any Anki edits (`pull.ts`). When the
   default-off transfer setting is enabled, find old Anki notes by numeric
   block ID or a unique question linked to the same source note, across decks.
   Review the transfer and any differing text before creating Forge markers.
2. Parse the resulting note again, insert missing markers, and prepare expanded
   cards (`media.ts`). Validate after each Markdown transformation.
3. Build a side-effect-free push plan (`sync.ts`) and show its preview. A tracked
   Anki note is eligible for deletion only when its marker is absent from the
   source, even if the parser failed to recognize its card.
4. Upload media and apply Anki operations. The executor changes matching old
   notes to Forge note types in place and checks that Anki retained their card
   IDs before recording the mapping. It reports per-card results;
   `state.ts` records only successful operations. Uncertain creations retain
   their marker so a later sync can reconcile them by Forge key.

Markdown writes compare the current file with the text that was reviewed. If it
changed meanwhile, the operation stops and can be retried.

## Module boundaries

- `parser.ts` detects cards and diagnostics. `markdown-edits.ts` owns marker and
  source-text edits.
- `render.ts` converts card content to Anki HTML and fingerprints render inputs.
  `models.ts` contains the static Anki model templates and CSS.
- `pull.ts` and `sync.ts` perform their respective operations and return state
  changes. `state.ts` applies those changes after successful writes.
- `main.ts` registers Obsidian commands and coordinates the reviewed workflow.

## Safety checks

Keep regression tests for multiline math, code fences, comments, marker
placement, conflict choices, and partial Anki failures. Run `npm run check`
before shipping; it runs Vitest, TypeScript, and the production build. Tests use
mocked Obsidian and Anki APIs, so a release should also be exercised in a test
vault with AnkiConnect.

Changing a card between basic, reversed, and cloze requires an Anki note model
migration. The current executor reports this instead of applying fields to an
incompatible model. Media files in different folders that share a filename also
need a future stable naming scheme to avoid collisions in Anki's media folder.
