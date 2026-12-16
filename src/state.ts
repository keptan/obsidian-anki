import type { CardSnapshot, PluginState } from "./domain";
import type { SyncResult } from "./sync";
import type { PullSummary } from "./pull";
import { fingerprint, snapshot } from "./render";

const unsafeCardKeys = new Set(["__proto__", "constructor", "prototype"]);

/** Create a card lookup that cannot inherit or mutate Object.prototype. */
export function createState(): PluginState {
  return {
    version: 1,
    cards: Object.create(null) as PluginState["cards"],
  };
}

/** Copy persisted data into a safe lookup and discard reserved property names. */
export function loadState(persisted?: PluginState): PluginState {
  const state = createState();
  if (!persisted?.cards) return state;
  state.pendingTransfers = persisted.pendingTransfers;
  for (const [key, card] of Object.entries(persisted.cards))
    if (!unsafeCardKeys.has(key)) state.cards[key] = card;
  return state;
}

/** Record only Anki operations that completed successfully. */
export function commitSyncResult(
  state: PluginState,
  result: SyncResult,
  deck: string,
  filePath: string,
  sourceSnapshots: Map<string, CardSnapshot>,
): void {
  const deleted = new Set(result.deletedIds);
  for (const [key, stored] of Object.entries(state.cards))
    if (deleted.has(stored.noteId)) delete state.cards[key];
  for (const { card, noteId, preservedTags, needsRetry } of result.succeeded)
    if (card.key)
      state.cards[card.key] = {
        noteId,
        fingerprint: needsRetry ? "" : fingerprint(card),
        deck,
        source: sourceSnapshots.get(card.key) ?? snapshot(card),
        remote: {
          ...snapshot(card),
          tags: [...new Set([...card.tags, ...(preservedTags ?? [])])].sort(),
        },
        filePath,
        preservedTags,
      };
}

export function commitPullResult(
  state: PluginState,
  result: PullSummary,
): void {
  for (const change of result.stateChanges) {
    if (change.type === "detach") delete state.cards[change.key];
    else {
      const stored = state.cards[change.key];
      if (stored) {
        stored.source = change.authored;
        stored.fingerprint = "";
        stored.remote = change.value;
        stored.preservedTags = change.value.tags.filter(
          (tag) => !change.authored.tags.includes(tag),
        );
      }
    }
  }
}
