import type { AnkiCreateNote } from "./anki";
import { AnkiClient, AnkiError } from "./anki";
import type { ParsedCard } from "./domain";
import { renderCard, snapshot } from "./render";
import { modelDefinitions } from "./models";
import { preflightTransfer, verifyTransfer } from "./transfer";
import type { PendingTransfer } from "./domain";

import { changedCards, type SyncPlan } from "./planner";
export { type SyncPlan, isZeroingPlan, planSync } from "./planner";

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
  succeeded: {
    card: ParsedCard;
    noteId: number;
    preservedTags?: string[];
    needsRetry?: boolean;
  }[];
  deletedIds: number[];
  migratedIds: number[];
}

const model = (card: ParsedCard) =>
  card.kind === "cloze"
    ? "Anki Forge Cloze"
    : card.kind === "reversed"
      ? "Anki Forge Basic (reversed)"
      : "Anki Forge Basic";

export class SyncEngine {
  constructor(private readonly anki: AnkiClient) {}
  async apply(
    plan: SyncPlan,
    deck: string,
    sourceLink: string,
    managedTags: string[] = [],
    checkpoint?: (item: PendingTransfer) => Promise<void>,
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
    const changed = changedCards(plan);
    if (changed.length) {
      await this.ensureModels(changed);
      await this.anki.createDeck(deck);
    }
    for (const { card, existing } of plan.migrate ?? []) {
      let attempted = false;
      try {
        const pending = await preflightTransfer(
          this.anki,
          existing,
          card,
          model(card),
        );
        const preservedTags = existing.tags.filter(
          (tag) => !card.tags.includes(tag) && !managedTags.includes(tag),
        );
        const remote = snapshot(card);
        remote.tags = [...new Set([...remote.tags, ...preservedTags])].sort();
        await checkpoint?.({
          ...pending,
          baseline: {
            noteId: existing.noteId,
            fingerprint: "",
            deck,
            remote,
            preservedTags,
          },
        });
        const tags = [
          ...new Set([...existing.tags, ...card.tags, ...managedTags]),
        ];
        attempted = true;
        await this.anki.updateNoteModel(
          existing.noteId,
          model(card),
          renderCard(card, sourceLink),
          tags,
        );
        const [after] = await this.anki.notesInfo([existing.noteId]);
        await verifyTransfer(this.anki, pending, after, true);
        const entry = {
          card,
          noteId: existing.noteId,
          needsRetry: true,
          preservedTags,
        };
        succeeded.push(entry);
        migratedIds.push(existing.noteId);
        summary.migrated++;
        await this.anki.changeDeck(
          pending.cards.map((c) => c.cardId),
          deck,
        );
        entry.needsRetry = false;
      } catch (error) {
        if (attempted && card.key && !migratedIds.includes(existing.noteId))
          summary.uncertainKeys.push(card.key);
        summary.failures.push(
          `Line ${card.range.line}, legacy note ${existing.noteId}: ${error instanceof Error ? error.message : String(error)}`,
        );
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
        const wanted = new Set([
          ...card.tags,
          ...managedTags,
          ...(preservedTags ?? []),
        ]);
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
      if (plan.remove.length) await this.anki.deleteNotes(plan.remove);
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
    const { definitions } = modelDefinitions();
    const required = new Set<string>(cards.map((card) => model(card)));
    for (const definition of definitions.filter((item) =>
      required.has(item.modelName),
    )) {
      if (!existing.has(definition.modelName))
        await this.anki.createModel(definition);
      else {
        const fields = await this.anki.modelFieldNames(definition.modelName);
        const missing = definition.inOrderFields.filter(
          (field) => !fields.includes(field),
        );
        if (missing.length)
          throw new Error(
            `${definition.modelName} lacks ${missing.join(", ")}. Run Restore Forge templates and CSS to repair it.`,
          );
      }
    }
  }
}
