import { describe, expect, it, vi } from "vitest";
import type { AnkiNote } from "../src/anki";
import type { PluginState } from "../src/domain";

const controls = vi.hoisted(() => ({
  choice: "local" as "local" | "remote",
  beforeApproval: undefined as (() => void) | undefined,
}));
vi.mock("obsidian", () => ({
  htmlToMarkdown: (html: string) => html.replace(/<[^>]+>/g, "").trim(),
}));
vi.mock("../src/conflict-modal", () => ({
  ConflictModal: class {
    constructor(
      _app: unknown,
      _line: number,
      _local: unknown,
      _remote: unknown,
      private choose: (choice: "local" | "remote") => void,
    ) {}
    open() {
      this.choose(controls.choice);
    }
  },
}));
vi.mock("../src/sync-preview-modal", () => ({
  approvePull: async () => {
    controls.beforeApproval?.();
    return true;
  },
}));

import { pullFromAnki } from "../src/pull";
import { commitPullResult } from "../src/state";

function fixture(localAnswer: string, remoteAnswer: string) {
  let content = `Q::${localAnswer}\n^af-key\n`;
  const baseline = { kind: "basic" as const, front: "Q", back: "Original", tags: [] };
  const state: PluginState = {
    version: 1,
    cards: {
      key: {
        noteId: 7,
        fingerprint: "old",
        source: { ...baseline },
        remote: { ...baseline },
        filePath: "note.md",
      },
    },
  };
  const note: AnkiNote = {
    noteId: 7,
    modelName: "Anki Forge Basic",
    tags: [],
    fields: { ForgeKey: { value: "key" }, Front: { value: "<p>Q</p>" }, Back: { value: `<p>${remoteAnswer}</p>` } },
  };
  const app = {
    vault: {
      read: async () => content,
      process: async (_file: unknown, update: (source: string) => string) => {
        content = update(content);
      },
    },
  };
  const client = { notesInfo: async () => [note] };
  return {
    app,
    client,
    file: { path: "note.md" },
    state,
    content: () => content,
    edit: (value: string) => { content = value; },
  };
}

describe("pulling Anki edits", () => {
  it("commits remote baselines only after the note edit succeeds", async () => {
    controls.choice = "remote";
    controls.beforeApproval = undefined;
    const f = fixture("Original", "Remote");

    const result = await pullFromAnki(f.app as never, f.client as never, f.file as never, f.state);
    expect(f.content()).toContain("Q::Remote");
    expect(f.state.cards.key?.remote?.back).toBe("Original");

    commitPullResult(f.state, result);
    expect(f.state.cards.key?.source?.back).toBe("Remote");
    expect(f.state.cards.key?.remote?.back).toBe("Remote");
  });

  it("keeps the original baselines when Obsidian wins a conflict", async () => {
    controls.choice = "local";
    controls.beforeApproval = undefined;
    const f = fixture("Local", "Remote");

    const result = await pullFromAnki(f.app as never, f.client as never, f.file as never, f.state);

    expect(result.conflicts).toBe(1);
    expect(f.content()).toContain("Q::Local");
    expect(f.state.cards.key?.source?.back).toBe("Original");
    expect(f.state.cards.key?.remote?.back).toBe("Original");
  });

  it("rejects a stale pull without overwriting an edit made during review", async () => {
    controls.choice = "remote";
    const f = fixture("Original", "Remote");
    controls.beforeApproval = () => f.edit("Q::Edited while reviewing\n^af-key\n");

    await expect(
      pullFromAnki(f.app as never, f.client as never, f.file as never, f.state),
    ).rejects.toThrow("changed while Anki edits were being reviewed");

    expect(f.content()).toContain("Edited while reviewing");
    expect(f.state.cards.key?.source?.back).toBe("Original");
    expect(f.state.cards.key?.remote?.back).toBe("Original");
    controls.beforeApproval = undefined;
  });
  it("rejects malformed Anki math before changing the Markdown note", async () => {
    controls.choice = "remote";
    controls.beforeApproval = undefined;
    const f = fixture("Original", "$$\nx");

    await expect(
      pullFromAnki(f.app as never, f.client as never, f.file as never, f.state),
    ).rejects.toThrow("Unterminated display math");

    expect(f.content()).toBe("Q::Original\n^af-key\n");
    expect(f.state.cards.key?.remote?.back).toBe("Original");
  });
});
