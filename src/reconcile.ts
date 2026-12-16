import { type App, TFile } from "obsidian";
import type { AnkiClient, AnkiNote } from "./anki";
import type { PluginState, ParsedCard } from "./domain";
import { findForgeMarkers } from "./markdown-edits";
import { snapshot } from "./render";

export async function reconcileKeys(
  app: App,
  state: PluginState,
  client: AnkiClient,
  cards: ParsedCard[],
  filePath: string,
) {
  const keys = cards.flatMap((card) => (card.key ? [card.key] : []));
  const requested = new Set(keys);
  const ids = new Set<number>();
  for (const key of keys) {
    const stored = state.cards[key];
    if (stored) ids.add(stored.noteId);
  }
  // Include both cached IDs and current search hits, then check exact keys.
  // Anki searches may return extra matches because of case or wildcards.
  for (let i = 0; i < keys.length; i += 100) {
    const search = keys
      .slice(i, i + 100)
      .map((key) => `"ForgeKey:${key}"`)
      .join(" OR ");
    for (const id of await client.findNotes(search)) ids.add(id);
  }
  const notes: AnkiNote[] = [];
  const all = [...ids];
  for (let i = 0; i < all.length; i += 250)
    notes.push(...(await client.notesInfo(all.slice(i, i + 250))));
  const byKey = new Map<string, number>();
  for (const note of notes) {
    const key = note?.fields?.ForgeKey?.value;
    if (!key || !requested.has(key)) continue;
    if (byKey.has(key))
      throw new Error(
        `Multiple Anki notes share Forge key ${key}. Resolve the duplicate first.`,
      );
    byKey.set(key, note.noteId);
  }
  for (const card of cards)
    if (card.key) {
      const id = byKey.get(card.key);
      const stored = state.cards[card.key];
      if (
        stored?.filePath &&
        stored.filePath !== filePath &&
        (await fileStillOwnsKey(app, stored.filePath, card.key))
      )
        throw new Error(
          `Forge key ${card.key} also exists in ${stored.filePath}. Remove or replace one block ID before syncing.`,
        );
      if (!stored && id) {
        const baseline = snapshot(card);
        state.cards[card.key] = {
          noteId: id,
          fingerprint: "",
          source: baseline,
          remote: baseline,
          filePath,
        };
      } else if (stored && id && id !== stored.noteId)
        state.cards[card.key] = {
          ...stored,
          noteId: id,
          fingerprint: "",
          filePath,
        };
      else if (stored && stored.filePath !== filePath) {
        stored.filePath = filePath;
        stored.fingerprint = "";
      }
    }
  return notes;
}
async function fileStillOwnsKey(
  app: App,
  path: string,
  key: string,
): Promise<boolean> {
  const candidate = app.vault.getAbstractFileByPath(path);
  if (!(candidate instanceof TFile)) return false;
  return findForgeMarkers(await app.vault.cachedRead(candidate)).has(key);
}
