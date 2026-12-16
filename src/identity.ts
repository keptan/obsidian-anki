import type { AnkiClient, AnkiNote } from "./anki";
import type { PluginState } from "./domain";
import type { SyncPlan } from "./sync";

export function assertIdentity(note: AnkiNote, key: string) {
  if (note.fields.ForgeKey?.value !== key)
    throw new Error(
      `Anki note ${note.noteId} no longer owns ^af-${key}. Check the active profile and Forge keys.`,
    );
}

// A preview may remain open while Anki changes. Verify the reviewed versions
// and the ownership of deletion targets immediately before applying the plan.
export async function verifyTargets(
  client: AnkiClient,
  state: PluginState,
  plan: SyncPlan,
  filePath: string,
) {
  const reviewed = [...plan.update, ...plan.migrate].map(
    (item) => item.existing,
  );
  const ids = [...reviewed.map((note) => note.noteId), ...plan.remove];
  if (!ids.length) return;
  if (new Set(ids).size !== ids.length)
    throw new Error(
      "Several operations target the same Anki note. Check the card IDs.",
    );
  const fresh = new Map(
    (await client.notesInfo(ids)).map((note) => [note.noteId, note]),
  );
  for (const note of reviewed) {
    if (JSON.stringify(fresh.get(note.noteId)) !== JSON.stringify(note))
      throw new Error(
        `Anki note ${note.noteId} changed during review. Retry the sync.`,
      );
  }
  for (const { card, existing } of plan.update)
    assertIdentity(existing, card.key!);
  const deleting = new Set(plan.remove);
  const verified = new Set<number>();
  for (const [key, stored] of Object.entries(state.cards)) {
    if (!deleting.has(stored.noteId)) continue;
    if (stored.filePath !== filePath)
      throw new Error("Card moved during review. Retry the sync.");
    const note = fresh.get(stored.noteId);
    if (note) assertIdentity(note, key);
    if (verified.has(stored.noteId))
      throw new Error(
        "Different Forge keys refer to the same deletion target.",
      );
    verified.add(stored.noteId);
  }
  if (deleting.size !== verified.size)
    throw new Error("Card ownership changed during review. Retry the sync.");
}
