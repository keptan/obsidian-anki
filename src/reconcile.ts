import { type App, TFile } from "obsidian";
import type { AnkiClient } from "./anki";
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
  for (const card of cards)
    if (card.key) {
      const ids = await client.findNotes(`ForgeKey:${card.key}`);
      if (ids.length > 1)
        throw new Error(
          `Multiple Anki notes share Forge key ${card.key}. Resolve the duplicate first.`,
        );
      const stored = state.cards[card.key];
      if (
        stored?.filePath &&
        stored.filePath !== filePath &&
        (await fileStillOwnsKey(app, stored.filePath, card.key))
      )
        throw new Error(
          `Forge key ${card.key} also exists in ${stored.filePath}. Remove or replace one block ID before syncing.`,
        );
      if (!stored && ids.length) {
        const baseline = snapshot(card);
        state.cards[card.key] = {
          noteId: ids[0]!,
          fingerprint: "",
          source: baseline,
          remote: baseline,
          filePath,
        };
      } else if (stored && ids.length && !ids.includes(stored.noteId))
        state.cards[card.key] = {
          ...stored,
          noteId: ids[0]!,
          fingerprint: "",
          filePath,
        };
      else if (stored && stored.filePath !== filePath) {
        stored.filePath = filePath;
        stored.fingerprint = "";
      }
    }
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
