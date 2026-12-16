import type { AnkiNote } from "./anki";
import type { ParsedCard, PluginState } from "./domain";
import { fingerprint } from "./render";

export interface SyncPlan {
  cards: ParsedCard[];
  create: ParsedCard[];
  migrate: { card: ParsedCard; existing: AnkiNote }[];
  update: {
    card: ParsedCard;
    noteId: number;
    existing: AnkiNote;
    preservedTags?: string[];
  }[];
  remove: number[];
  unchanged: number;
}
export const isZeroingPlan = (plan: SyncPlan): boolean =>
  plan.cards.length === 0 && plan.remove.length > 0;

export function planSync(
  cards: ParsedCard[],
  state: PluginState,
  existing: Map<number, AnkiNote>,
  filePath = "",
  deck = "",
  presentKeys: Set<string> = new Set(),
  adoptions: Map<string, AnkiNote> = new Map(),
): SyncPlan {
  const liveKeys = new Set(
    cards.map((c) => c.key).filter((x): x is string => Boolean(x)),
  );
  const create: ParsedCard[] = [];
  const migrate: SyncPlan["migrate"] = [];
  const update: SyncPlan["update"] = [];
  let unchanged = 0;
  for (const card of cards) {
    const stored = card.key ? state.cards[card.key] : undefined;
    const noteId = stored?.noteId;
    const hash = fingerprint(card);
    const adoption = card.key ? adoptions.get(card.key) : undefined;
    if (adoption) migrate.push({ card, existing: adoption });
    else if (!noteId || !existing.has(noteId)) create.push(card);
    else if (
      !stored ||
      stored.fingerprint !== hash ||
      (deck.length > 0 && stored.deck !== deck)
    )
      update.push({
        card,
        noteId,
        existing: existing.get(noteId)!,
        preservedTags: stored?.preservedTags,
      });
    else unchanged++;
  }
  const remove = Object.entries(state.cards)
    .filter(
      ([key, value]) =>
        (!filePath || value.filePath === filePath) &&
        !liveKeys.has(key) &&
        !presentKeys.has(key),
    )
    .map(([, value]) => value.noteId);
  return { cards, create, migrate, update, remove, unchanged };
}

export function changedCards(plan: SyncPlan) {
  return [
    ...plan.create,
    ...plan.update.map((item) => item.card),
    ...plan.migrate.map((item) => item.card),
  ];
}
