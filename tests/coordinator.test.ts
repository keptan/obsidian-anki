import { expect, it, vi } from "vitest";
import type { TFile } from "obsidian";
import { SyncCoordinator } from "../src/coordinator";
import { DEFAULT_SETTINGS } from "../src/settings";
import { parseMarkdown } from "../src/parser";
import { fingerprint, snapshot } from "../src/render";
import { createState } from "../src/state";
import { approveSync } from "../src/sync-preview-modal";

vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal()),
  PluginSettingTab: class {},
  Modal: class {
    open() {}
  },
  Notice: class {},
}));
vi.mock("../src/conflict-modal", () => ({
  ConflictModal: class {
    constructor(
      _app: unknown,
      _line: number,
      _local: unknown,
      _remote: unknown,
      private choose: (choice: string) => void,
    ) {}
    open() {
      this.choose("cancel");
    }
  },
}));
vi.mock("../src/sync-preview-modal", () => ({
  approvePull: async () => true,
  approveSync: vi.fn(async () => true),
}));

function setup(local: string, remote: string) {
  let source = `Q::${local}\n^af-key\n`;
  const file = { path: "note.md" } as TFile;
  const app = {
    vault: {
      getName: () => "Vault",
      read: async () => source,
      process: async (_file: TFile, edit: (text: string) => string) => {
        source = edit(source);
      },
    },
  };
  const card = parseMarkdown("Q::A\n^af-key\n").cards[0]!;
  const state = createState();
  state.cards.key = {
    noteId: 1,
    deck: "Default",
    filePath: file.path,
    fingerprint: fingerprint(card),
    remote: snapshot(card),
    source: snapshot(card),
  };
  const note = {
    noteId: 1,
    modelName: "Anki Forge Basic",
    tags: [],
    cards: [5],
    fields: {
      Front: { value: "Q" },
      Back: { value: remote },
      ForgeKey: { value: "key" },
    },
  };
  const client = {
    version: async () => 6,
    findNotes: async () => [1],
    notesInfo: async () => [note],
    updateNoteFields: vi.fn(),
  };
  const coordinator = new SyncCoordinator(
    app as never,
    DEFAULT_SETTINGS,
    state,
    vi.fn(),
    () => client as never,
  );
  return {
    sync: () => coordinator.sync(file),
    read: () => source,
    note,
    client,
  };
}

it("ends a cancelled conflict before the push preview", async () => {
  const f = setup("Local", "Remote");
  expect(await f.sync()).toBe("cancelled");
  expect(approveSync).not.toHaveBeenCalled();
  expect(f.read()).toBe("Q::Local\n^af-key\n");
});

it("rejects stale identity and an answer that would steal the marker", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const f = setup("A", "First<br>Other::Answer");
    f.note.fields.ForgeKey.value = "wrong";
    expect(await f.sync()).toBe("failed");
    f.note.fields.ForgeKey.value = "key";
    expect(await f.sync()).toBe("failed");
    expect(f.read()).toBe("Q::A\n^af-key\n");
    expect(f.client.updateNoteFields).not.toHaveBeenCalled();
    expect(log.mock.calls[1]?.[1].message).toMatch(/number of flashcards/);
  } finally {
    log.mockRestore();
  }
});

it("allows repeated unchanged syncs with a read-only Anki client", async () => {
  const f = setup("A", "A");
  expect(await f.sync()).toBe("unchanged");
  expect(await f.sync()).toBe("unchanged");
  expect(f.client.updateNoteFields).not.toHaveBeenCalled();
});

vi.mock("../src/legacy-modal", () => ({
  chooseLegacy: async () => "transfer",
  chooseLegacyText: async () => "remote",
}));

it("stages legacy text through cancellation, then recovers a lost conversion response", async () => {
  const id = 1782105586791;
  const file = { path: "old.md", name: "old.md" } as TFile;
  const original = `Q::Local ^${id}\n`;
  let source = original;
  const app = {
    vault: {
      getName: () => "Vault",
      getMarkdownFiles: () => [file],
      read: async () => source,
      process: async (_: TFile, edit: (s: string) => string) => {
        source = edit(source);
      },
    },
  };
  const state = createState();
  const note = {
    noteId: id,
    modelName: "Obsidian-basic",
    cards: [7],
    tags: [],
    fields: { Front: { value: "Q" }, Back: { value: "Remote" } },
  };
  const updateNoteModel = vi.fn(
    async (_id: number, modelName: string, fields: Record<string, string>) => {
      note.modelName = modelName;
      Object.assign(note.fields, { ForgeKey: { value: fields.ForgeKey } });
      throw new Error("lost response");
    },
  );
  const client = {
    version: async () => 6,
    findNotes: async () => [id],
    notesInfo: async () => [note],
    cardsInfo: async () => [{ cardId: 7, note: id, ord: 0, reps: 2 }],
    modelTemplates: async () => ({ Card: { Front: "{{Front}}" } }),
    modelNames: async () => ["Anki Forge Basic"],
    modelFieldNames: async () => ["Front", "Back", "Extra", "ForgeKey"],
    createDeck: vi.fn(),
    changeDeck: vi.fn(),
    addTags: vi.fn(),
    updateNoteFields: vi.fn(),
    updateNoteModel,
  };
  const sync = () =>
    new SyncCoordinator(
      app as never,
      { ...DEFAULT_SETTINGS, transferLegacyCards: true },
      state,
      vi.fn(),
      () => client as never,
    ).sync(file);
  vi.mocked(approveSync).mockResolvedValueOnce(false);
  expect(await sync()).toBe("cancelled");
  expect(source).toBe(original);
  expect(updateNoteModel).not.toHaveBeenCalled();
  expect(await sync()).toBe("partial");
  expect(source).toContain(`Remote ^${id}`);
  expect(state.pendingTransfers).toHaveLength(1);
  expect(await sync()).toBe("completed");
  expect(source).toMatch(/^Q::Remote\n\^af-/);
  expect(state.pendingTransfers).toHaveLength(0);
  expect(updateNoteModel).toHaveBeenCalledTimes(1);
});
