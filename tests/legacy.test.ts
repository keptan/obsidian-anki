import { describe, expect, it, vi } from "vitest";
import type { AnkiNote } from "../src/anki";
import { discoverLegacy, expectedCardCount, legacyDeckFromSource, removeLegacyIds } from "../src/legacy";
import { parseMarkdown } from "../src/parser";
import { planSync, SyncEngine } from "../src/sync";
import { createState, commitSyncResult } from "../src/state";
import { snapshot } from "../src/render";

const note = (noteId: number, front: string, back: string, modelName = "Obsidian-basic-source"): AnkiNote => ({
  noteId, modelName, tags: ["obsidian"],
  fields: { Front: { value: `<p>${front}</p>` }, Back: { value: `<p>${back}</p>` } },
  cards: [noteId],
});

describe("older Anki cards", () => {
  it("parses inline and standalone numeric IDs without sending them as answer text", () => {
    const cards = parseMarkdown("One::First ^1782105586791\nTwo::Second\n^1782105586815\n").cards;
    expect(cards.map((card) => [card.back, card.legacyId])).toEqual([
      ["First", 1782105586791], ["Second", 1782105586815],
    ]);
    const marked = "One::First ^1782105586791\n^af-one\nTwo::Second\n^af-two\n^1782105586815\n";
    expect(removeLegacyIds(marked, [1782105586791, 1782105586815], parseMarkdown(marked).cards))
      .not.toMatch(/\^178/);
    const special = parseMarkdown("Reverse:::Answer ^1783223554365\nHide {1:thing}\n^1782627497966\n").cards;
    expect(special.map((card) => [card.legacyId, expectedCardCount(card)])).toEqual([
      [1783223554365, 2], [1782627497966, 1],
    ]);
    const tagged = parseMarkdown("Why? #card\nBecause\n^1782105586791\nNext::A\n").cards;
    expect(tagged[0]?.back).toBe("Because");
    expect(tagged[0]?.legacyId).toBe(1782105586791);
  });

  it("finds old IDs and a unique card without an ID in its old deck", async () => {
    const cards = parseMarkdown("One::Local answer ^1782105586791\nTwo::Local answer\n").cards;
    const old = [note(1782105586791, "One", "Anki answer"), note(1782105587040, "Two", "Another Anki answer")];
    const client = {
      notesInfo: vi.fn(async (ids: number[]) => old.filter((item) => ids.includes(item.noteId))),
      findNotes: vi.fn(async () => old.map((item) => item.noteId)),
    };
    const matches = await discoverLegacy(client as never, cards, "Old::Deck");
    expect(matches.map((item) => [item.note.noteId, item.changed, item.matchedBy])).toEqual([
      [1782105586791, true, "id"], [1782105587040, true, "content"],
    ]);
    expect(client.findNotes).toHaveBeenCalledWith('deck:"Old::Deck"');
    expect(legacyDeckFromSource("---\ncards-deck: Old::Deck\n---\nOne::A"))
      .toBe("Old::Deck");
  });

  it("does not raise a text conflict for equivalent old HTML formatting", async () => {
    const cards = parseMarkdown("How *much*?::Enough ^1782105586791\n").cards;
    const old = note(1782105586791, "How <em>much</em>?", "Enough");
    const client = { notesInfo: async () => [old], findNotes: async () => [old.noteId] };
    expect((await discoverLegacy(client as never, cards, "Old"))[0]?.changed).toBe(false);
  });

  it("finds an unmarked card after it moves out of the old deck", async () => {
    const cards = parseMarkdown("Question::Answer\n").cards;
    const moved = note(1782105586791, "Question", "Answer");
    moved.fields.Source = { value: '<a href="obsidian://open?vault=NetVault&file=Financial%20Intelligence.md">Financial Intelligence</a>' };
    const findNotes = vi.fn(async (query: string) =>
      query.startsWith("deck:") ? [] : [moved.noteId]);
    const client = {
      findNotes,
      notesInfo: async () => [moved],
    };
    const source = { vault: "NetVault", path: "Notes/Readings/Financial Intelligence.md", allowBasename: true };
    expect((await discoverLegacy(client as never, cards, "Old::Deck", source))[0]?.note.noteId)
      .toBe(moved.noteId);
    expect(findNotes).toHaveBeenCalledWith('"Source:*Financial%20Intelligence.md*"');
    expect(await discoverLegacy(client as never, cards, "Old::Deck",
      { ...source, vault: "AnotherVault" })).toEqual([]);
  });

  it("does not guess between duplicate fronts", async () => {
    const cards = parseMarkdown("Same::A\n").cards;
    const old = [note(1, "Same", "A"), note(2, "Same", "B")];
    const client = {
      notesInfo: async () => old,
      findNotes: async () => [1, 2],
    };
    expect(await discoverLegacy(client as never, cards, "Old")).toEqual([]);
    const sameLocalFront = parseMarkdown("Same::A\nSame::B\n").cards;
    expect(await discoverLegacy({ notesInfo: async () => [old[0]], findNotes: async () => [1] } as never, sameLocalFront, "Old"))
      .toEqual([]);
  });

  it("converts a note in place and records it only if the Anki card ID survives", async () => {
    const card = parseMarkdown("One::Answer\n^af-newkey\n").cards[0]!;
    const old = note(1782105586791, "One", "Answer");
    const plan = planSync([card], createState(), new Map(), "note.md", "New", new Set(), new Map([["newkey", old]]));
    expect(plan.create).toEqual([]);
    expect(plan.migrate).toHaveLength(1);
    const updateNoteModel = vi.fn(async () => null);
    const fake = {
      modelTemplates: async () => ({ Card: { Front: "{{Front}}" } }),
      cardsInfo: async () => [{ cardId: old.noteId, note: old.noteId, ord: 0, reps: 4 }],
      modelNames: async () => [], createModel: async () => 1, createDeck: async () => 1,
      updateNoteModel, notesInfo: async () => [{ ...old, modelName: "Anki Forge Basic",
        fields: { ...old.fields, ForgeKey: { value: "newkey" } } }],
      changeDeck: async () => null, deleteNotes: async () => null,
    };
    const result = await new SyncEngine(fake as never).apply(plan, "New", "source");
    const state = createState();
    commitSyncResult(state, result, "New", "note.md", new Map([["newkey", snapshot(card)]]));
    expect(result.summary.migrated).toBe(1);
    expect(result.migratedIds).toEqual([old.noteId]);
    expect(state.cards.newkey?.noteId).toBe(old.noteId);
    expect(state.cards.newkey?.preservedTags).toEqual(["obsidian"]);
    expect(updateNoteModel).toHaveBeenCalledWith(old.noteId, "Anki Forge Basic", expect.objectContaining({ ForgeKey: "newkey" }), ["obsidian"]);
  });

  it("does not mark a conversion successful if Anki replaces its card ID", async () => {
    const card = parseMarkdown("One::Answer\n^af-newkey\n").cards[0]!;
    const old = note(1782105586791, "One", "Answer");
    const plan = planSync([card], createState(), new Map(), "note.md", "New", new Set(), new Map([["newkey", old]]));
    const fake = {
      modelTemplates: async () => ({ Card: { Front: "{{Front}}" } }),
      cardsInfo: async () => [{ cardId: old.noteId, note: old.noteId, ord: 0, reps: 4 }],
      modelNames: async () => [], createModel: async () => 1, createDeck: async () => 1,
      updateNoteModel: async () => null,
      notesInfo: async () => [{ ...old, modelName: "Anki Forge Basic", cards: [9],
        fields: { ...old.fields, ForgeKey: { value: "newkey" } } }],
      deleteNotes: async () => null,
    };
    const result = await new SyncEngine(fake as never).apply(plan, "New", "source");
    expect(result.succeeded).toEqual([]);
    expect(result.summary.uncertainKeys).toEqual(["newkey"]);
    const state = createState();
    commitSyncResult(state, result, "New", "note.md", new Map());
    expect(state.cards.newkey).toBeUndefined();
    expect(result.summary.failures[0]).toContain("changed the card IDs");
  });
});
