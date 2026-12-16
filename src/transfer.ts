import type { AnkiClient, AnkiNote } from "./anki";
import type { ParsedCard, PendingTransfer, PluginState } from "./domain";
import { expectedCardCount } from "./legacy";

export async function preflightTransfer(
  client: AnkiClient,
  note: AnkiNote,
  card: ParsedCard,
  target: string,
): Promise<PendingTransfer> {
  const ids = note.cards ?? [];
  const ordinals =
    card.kind === "cloze"
      ? new Set(
          [...card.front.matchAll(/\{\{c(\d+)::/g)].map(
            (m) => Number(m[1]) - 1,
          ),
        )
      : new Set(card.kind === "reversed" ? [0, 1] : [0]);
  if (
    !card.key ||
    !ids.length ||
    ids.length !== expectedCardCount(card) ||
    !note.modelName.startsWith("Obsidian-")
  )
    throw new Error(
      "Incompatible legacy model or card count. Transfer skipped.",
    );
  // updateNoteModel clears every old field, including user-added fields.
  const groups =
    card.kind === "cloze"
      ? [["cloze", "text", "front"]]
      : [
          ["front", "question"],
          ["back", "answer"],
        ];
  const names = Object.keys(note.fields).map((name) => name.toLowerCase());
  const mapped = groups.map((group) =>
    group.find((name) => names.includes(name)),
  );
  const extra = Object.entries(note.fields).filter(
    ([name, field]) =>
      field.value.trim() &&
      name.toLowerCase() !== "source" &&
      !mapped.includes(name.toLowerCase()),
  );
  if (extra.length)
    throw new Error(
      `Transfer would discard fields: ${extra.map(([name]) => name).join(", ")}.`,
    );
  const templates = Object.values(await client.modelTemplates(target));
  if (
    templates.length !== (card.kind === "reversed" ? 2 : 1) ||
    (card.kind === "cloze") !== templates.some((t) => /{{cloze:/i.test(t.Front))
  )
    throw new Error(
      "The destination templates do not match the expected card type.",
    );
  const info = await client.cardsInfo(ids);
  const cards = info.map(({ cardId, ord, reps, note: owner }) => {
    if (owner !== note.noteId || !ids.includes(cardId) || !ordinals.delete(ord))
      throw new Error(
        "Card positions differ. Transfer would risk review history.",
      );
    return { cardId, ord, reps };
  });
  if (ordinals.size || new Set(cards.map((c) => c.cardId)).size !== ids.length)
    throw new Error("Cannot verify every original Anki card.");
  return {
    key: card.key,
    noteId: note.noteId,
    oldModel: note.modelName,
    target,
    cards,
  };
}

export async function verifyTransfer(
  client: AnkiClient,
  pending: PendingTransfer,
  note?: AnkiNote,
  immediate = false,
) {
  if (
    !note ||
    note.noteId !== pending.noteId ||
    note.modelName !== pending.target ||
    note.fields.ForgeKey?.value !== pending.key ||
    note.cards?.length !== pending.cards.length ||
    pending.cards.some((c) => !note.cards?.includes(c.cardId))
  )
    throw new Error(
      "Anki changed the card IDs or model. Review this transfer in Anki before retrying.",
    );
  const info = await client.cardsInfo(note.cards);
  if (
    !pending.cards.every((c) =>
      info.some(
        (now) =>
          now.cardId === c.cardId &&
          now.ord === c.ord &&
          (!immediate || now.reps === c.reps) &&
          now.note === pending.noteId,
      ),
    )
  )
    throw new Error(
      "Anki changed the card positions or review counts. Review the transfer in Anki.",
    );
}

// Never fall through to ordinary reconciliation for a partially converted note.
export async function recoverTransfers(
  client: AnkiClient,
  state: PluginState,
  cards: ParsedCard[],
) {
  const keys = new Set(cards.map((c) => c.key));
  const pending = state.pendingTransfers?.filter((p) => keys.has(p.key)) ?? [];
  const retry: string[] = [];
  for (const item of pending) {
    const [note] = await client.notesInfo([item.noteId]);
    if (
      note?.modelName === item.oldModel &&
      note.cards?.length === item.cards.length &&
      item.cards.every((c) => note.cards?.includes(c.cardId))
    )
      retry.push(item.key);
    else await verifyTransfer(client, item, note);
  }
  return { pending, retry };
}
