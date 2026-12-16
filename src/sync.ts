import type { AnkiCreateNote, AnkiNote } from "./anki";
import { AnkiClient, AnkiError } from "./anki";
import type { ParsedCard, PluginState } from "./domain";
import { fingerprint, renderCard } from "./render";
import { modelDefinitions } from "./models";
import { expectedCardCount } from "./legacy";

export interface SyncPlan {
  cards: ParsedCard[];
  create: ParsedCard[];
  migrate: { card: ParsedCard; existing: AnkiNote }[];
  update: { card: ParsedCard; noteId: number; existing: AnkiNote; preservedTags?: string[] }[];
  remove: number[];
  unchanged: number;
}
export interface SyncSummary {
  created: number;
  migrated: number;
  updated: number;
  deleted: number;
  unchanged: number;
  failures: string[];
  uncertainKeys: string[];
}
export interface SyncResult {
  summary: SyncSummary;
  succeeded: { card: ParsedCard; noteId: number; preservedTags?: string[]; needsRetry?: boolean }[];
  deletedIds: number[];
  migratedIds: number[];
}

export const isZeroingPlan = (plan: SyncPlan): boolean =>
  plan.cards.length === 0 && plan.remove.length > 0;

const model = (card: ParsedCard) =>
  card.kind === "cloze"
    ? "Anki Forge Cloze"
    : card.kind === "reversed"
      ? "Anki Forge Basic (reversed)"
      : "Anki Forge Basic";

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
      update.push({ card, noteId, existing: existing.get(noteId)!, preservedTags: stored?.preservedTags });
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

export class SyncEngine {
  constructor(private readonly anki: AnkiClient) {}
  async apply(
    plan: SyncPlan,
    deck: string,
    sourceLink: string,
    managedTags: string[] = [],
  ): Promise<SyncResult> {
    const summary: SyncSummary = {
      created: 0,
      migrated: 0,
      updated: 0,
      deleted: 0,
      unchanged: plan.unchanged,
      failures: [],
      uncertainKeys: [],
    };
    const succeeded: SyncResult["succeeded"] = [];
    const deletedIds: number[] = [];
    const migratedIds: number[] = [];
    await this.ensureModels(plan.cards);
    await this.anki.createDeck(deck);
    for (const { card, existing } of plan.migrate ?? []) {
      let converted = false;
      try {
        const before = existing.cards ?? [];
        if (before.length !== expectedCardCount(card))
          throw new Error("The old card count differs from the Forge note type; review history cannot be safely transferred.");
        const tags = [...new Set([...existing.tags, ...card.tags, ...managedTags])];
        await this.anki.updateNoteModel(existing.noteId, model(card), renderCard(card, sourceLink), tags);
        converted = true;
        const after = (await this.anki.notesInfo([existing.noteId]))[0];
        if (!after || after.modelName !== model(card) ||
          after.fields.ForgeKey?.value !== card.key ||
          before.some((id) => !after.cards?.includes(id)) || after.cards?.length !== before.length)
          throw new Error("Anki changed the card IDs during note type conversion. Review this note in Anki before retrying.");
        await this.anki.changeDeck(after.cards ?? [], deck);
        succeeded.push({ card, noteId: existing.noteId,
          preservedTags: existing.tags.filter((tag) => !card.tags.includes(tag) && !managedTags.includes(tag)) });
        migratedIds.push(existing.noteId);
        summary.migrated++;
      } catch (error) {
        if (converted)
          succeeded.push({ card, noteId: existing.noteId, needsRetry: true,
            preservedTags: existing.tags.filter((tag) => !card.tags.includes(tag) && !managedTags.includes(tag)) });
        else if (card.key && error instanceof AnkiError && error.deliveryUnknown)
          summary.uncertainKeys.push(card.key);
        summary.failures.push(`Line ${card.range.line}, legacy note ${existing.noteId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (plan.create.length) {
      const notes: AnkiCreateNote[] = plan.create.map((card) => ({
        deckName: deck,
        modelName: model(card),
        fields: renderCard(card, sourceLink),
        tags: [...new Set([...card.tags, ...managedTags])],
        // ForgeKey, not first-field text, is the identity. Anki's native
        // duplicate check rejects legitimate clozes/basic cards that happen
        // to share text and often reports only "unknown reason".
        options: { allowDuplicate: true },
      }));
      // A duplicate or malformed note must not abort creation of unrelated cards.
      // Keep a small worker pool so large notes remain fast without flooding AnkiConnect.
      let cursor = 0;
      const worker = async () => {
        while (cursor < notes.length) {
          const index = cursor++;
          const note = notes[index];
          const card = plan.create[index];
          if (!note || !card) continue;
          try {
            const id = await this.addNote(note);
            succeeded.push({ card, noteId: id });
            summary.created++;
          } catch (error) {
            // A failed transport may still complete in Anki. Keep its Forge
            // marker so the next sync can find and adopt the remote note.
            if (
              card.key &&
              error instanceof AnkiError &&
              error.action === "addNote" &&
              error.deliveryUnknown
            )
              summary.uncertainKeys.push(card.key);
            summary.failures.push(
              `Line ${card.range.line}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(4, notes.length) }, worker),
      );
    }
    for (const { card, noteId, existing, preservedTags } of plan.update) {
      try {
        if (existing.modelName && existing.modelName !== model(card))
          throw new Error(
            `Card type changed from ${existing.modelName} to ${model(card)}. This needs an Anki note model migration.`,
          );
        const wanted = new Set([...card.tags, ...managedTags, ...preservedTags ?? []]);
        const current = new Set(existing.tags);
        await this.anki.updateNoteFields(noteId, renderCard(card, sourceLink));
        const added = [...wanted].filter((tag) => !current.has(tag));
        const removed = [...current].filter((tag) => !wanted.has(tag));
        if (added.length) await this.anki.addTags([noteId], added.join(" "));
        if (removed.length)
          await this.anki.removeTags([noteId], removed.join(" "));
        const cardIds =
          existing.cards ?? (await this.anki.findCards(`nid:${noteId}`));
        await this.anki.changeDeck(cardIds, deck);
        succeeded.push({ card, noteId, preservedTags });
        summary.updated++;
      } catch (error) {
        summary.failures.push(
          `Line ${card.range.line}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    try {
      await this.anki.deleteNotes(plan.remove);
      deletedIds.push(...plan.remove);
      summary.deleted = plan.remove.length;
    } catch (error) {
      summary.failures.push(
        `Deleting Anki notes: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { summary, succeeded, deletedIds, migratedIds };
  }

  private async addNote(note: AnkiCreateNote): Promise<number> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const id = await this.anki.addNote(note);
        if (id) return id;
        const detail = await this.anki.canAddNotesWithErrorDetail([note]);
        const reason = detail[0]?.error;
        if (reason) throw new Error(reason);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/unknown reason/i.test(message) || attempt === 2) throw error;
      }
      // Anki can briefly reject note generation immediately after its model
      // templates are updated, despite validating the same note successfully.
      await new Promise((resolve) =>
        window.setTimeout(resolve, 150 * (attempt + 1)),
      );
    }
    throw new Error("Anki rejected the note after retrying");
  }

  private async ensureModels(cards: ParsedCard[]) {
    const existing = new Set(await this.anki.modelNames());
    const { definitions, css } = modelDefinitions();
    const required = new Set<string>(cards.map((card) => model(card)));
    for (const definition of definitions.filter((item) =>
      required.has(item.modelName),
    )) {
      if (!existing.has(definition.modelName))
        await this.anki.createModel(definition);
      else {
        const fields = await this.anki.modelFieldNames(definition.modelName);
        // Extra fields may contain user-authored data across the entire model.
        // Forge owns its required fields, but must not delete fields it did not create.
        for (const field of definition.inOrderFields)
          if (!fields.includes(field))
            await this.anki.modelFieldAdd(definition.modelName, field);
        for (const [index, field] of definition.inOrderFields.entries())
          await this.anki.modelFieldReposition(
            definition.modelName,
            field,
            index,
          );
        await this.anki.updateModelTemplates(
          definition.modelName,
          Object.fromEntries(
            definition.cardTemplates.map((template) => [
              template.Name,
              { Front: template.Front, Back: template.Back },
            ]),
          ),
        );
        await this.anki.updateModelStyling(definition.modelName, css);
      }
    }
  }
}
