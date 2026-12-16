# Sync architecture

A Markdown card's `^af-...` marker identifies the card across syncs. Anki note
IDs are cached lookups. Forge checks the remote key before trusting a cached ID.

## File sync

1. `main.ts` registers commands, handles renames and serializes plugin data
   writes. `coordinator.ts` locks the file object for each operation and reports
   completed, unchanged, partial, cancelled, failed or busy to bulk commands.
2. `scanner.ts` tracks protected regions and source offsets. `parser.ts` uses
   that scan for card boundaries, marker lookahead, context and diagnostics.
   `markdown-edits.ts` edits source ranges. `validation.ts` checks that the
   resulting cards have the expected order, keys, types, text and tags.
3. After recovery, `reconcile.ts` searches up to 100 keys at a time and reads
   up to 250 notes at a time. `pull.ts` uses this snapshot for the reviewed
   pull. Cancelling a pull ends the sync. Approved Markdown edits are saved
   independently of a later push decision.
4. `legacy.ts` finds one-to-one matches by numeric ID or a unique question
   linked to the same source. `stage-transfers.ts` stages text choices in
   memory. New markers are staged with those edits until push approval.
5. `media.ts` expands note sections and hashes attachment bytes. The rendered
   copy uses content-addressed filenames. `state.ts` keeps authored and
   expanded snapshots separate so unrelated remote edits retain source links.
6. `planner.ts` computes a push plan without writes. A deletion requires file
   ownership and an absent marker, even when a card no longer parses.
   `identity.ts` checks the remote targets after preview. Markdown writes
   check the reviewed source against the current file.
7. `sync.ts` applies approved changes. Unchanged plans make no Anki writes.
   Required models are created on demand. Restoring templates and CSS on
   existing models requires the separate command in `model-maintenance.ts`.
   Changes between existing Forge card types still require manual migration.
8. `state.ts` records successful operations. Uncertain creations retain their
   marker for reconciliation. Failed uploads skip the affected cards.

## Transfer recovery

`transfer.ts` checks field compatibility, destination templates, original
card ownership and ordinals before conversion. Forge saves the expected IDs,
positions, review counts and baselines before sending the conversion request.
It verifies the result before committing the mapping or removing numeric IDs.
The checkpoint survives lost responses and interruptions during cleanup.

A later sync can retry an unchanged old note or finish a verified conversion.
Unexpected card IDs, positions or models stop recovery for manual review.
AnkiConnect conversion and Obsidian writes are separate operations. Forge
cannot roll back changes inside Anki after a failed verification.

## Verification

Run `npm run check` for Vitest, TypeScript, the production bundle and packaging.
The suite mocks Obsidian and AnkiConnect. Before release, exercise a disposable
vault and Anki profile with legacy notes, conflicting edits, same-name media,
interrupted transfers and repeated unchanged syncs.
