import { validateEdit } from "./validation";
import { assertIdentity } from "./identity";
import { htmlToMarkdown, type App, type TFile } from "obsidian";
import type { AnkiClient, AnkiNote } from "./anki";
import { ConflictModal } from "./conflict-modal";
import type { CardSnapshot, PluginState } from "./domain";
import {
  applyRemoteCards,
  assertValidDocument,
  type ParserOptions,
  parseMarkdown,
  removeForgeMarkers,
} from "./parser";
import { preserveEquivalentMarkdown, snapshot } from "./render";
import { approvePull } from "./sync-preview-modal";

const equal = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
function field(note: AnkiNote, name: string, original: string) {
  return preserveEquivalentMarkdown(
    note.fields[name]?.value ?? "",
    original,
    htmlToMarkdown,
  );
}
function remoteSnapshot(note: AnkiNote, fallback: CardSnapshot): CardSnapshot {
  const frontField = field(note, "Front", fallback.front);
  const clozeField = field(note, "Cloze", fallback.front);
  const front = fallback.kind === "cloze" ? clozeField : frontField;
  return {
    kind: fallback.kind,
    front,
    back: fallback.kind === "cloze" ? "" : field(note, "Back", fallback.back),
    tags: [...note.tags].sort(),
  };
}

export interface PullSummary {
  source: string;
  cancelled: boolean;
  reviewed: Map<number, AnkiNote>;
  changed: number;
  detached: number;
  conflicts: number;
  stateChanges: (
    | { key: string; type: "detach" }
    | {
        key: string;
        type: "remote";
        value: CardSnapshot;
        authored: CardSnapshot;
      }
  )[];
}
export async function pullFromAnki(
  app: App,
  client: AnkiClient,
  file: TFile,
  state: PluginState,
  options: Partial<ParserOptions> = {},
  managedTags: string[] = [],
  reconciled?: { source: string; notes: AnkiNote[] },
): Promise<PullSummary> {
  const source = await app.vault.read(file);
  if (reconciled && source !== reconciled.source)
    throw new Error("Note changed during reconciliation. Retry sync.");
  const doc = parseMarkdown(source, options);
  assertValidDocument(doc);
  const tracked = doc.cards.filter((c) => c.key && state.cards[c.key]);
  const notes =
    reconciled?.notes ??
    (await client.notesInfo(tracked.map((c) => state.cards[c.key!]!.noteId)));
  const byId = new Map(notes.map((n) => [n.noteId, n]));
  const detached: string[] = [];
  const struck: typeof tracked = [];
  const changes: { card: (typeof tracked)[number]; value: CardSnapshot }[] = [];
  const stateChanges: PullSummary["stateChanges"] = [];
  let conflicts = 0;
  let cancelled = false;
  for (const card of tracked) {
    const key = card.key!;
    const stored = state.cards[key]!;
    if (stored.filePath && stored.filePath !== file.path)
      throw new Error(
        `Forge key ${key} belongs to ${stored.filePath}. Sync manually to reconcile it.`,
      );
    const note = byId.get(stored.noteId);
    if (!note) {
      detached.push(key);
      struck.push(card);
      stateChanges.push({ key, type: "detach" });
      continue;
    }
    assertIdentity(note, key);
    const local = snapshot(card);
    const remote = remoteSnapshot(
      note,
      stored.remote ?? stored.source ?? local,
    );
    remote.tags = remote.tags.filter((tag) => !managedTags.includes(tag));
    const localChanged = stored.source ? !equal(local, stored.source) : false;
    const remoteChanged = stored.remote ? !equal(remote, stored.remote) : false;
    const accept = () => {
      const authored = { ...remote };
      for (const side of ["front", "back"] as const)
        if (stored.source && stored.remote?.[side] === remote[side])
          authored[side] = stored.source[side];
      if (stored.source && equal(remote.tags, stored.remote?.tags))
        authored.tags = stored.source.tags;
      changes.push({ card, value: authored });
      stateChanges.push({ key, type: "remote", value: remote, authored });
    };
    if (remoteChanged && !localChanged) {
      accept();
    } else if (remoteChanged && localChanged) {
      conflicts++;
      await new Promise<void>((resolve) =>
        new ConflictModal(app, card.range.line, local, remote, (choice) => {
          if (choice === "cancel") {
            cancelled = true;
            resolve();
            return;
          }
          if (choice === "remote") {
            accept();
          }
          // Keeping Obsidian does not change Anki yet. Preserve both
          // baselines until a later sync successfully uploads the local card.
          resolve();
        }).open(),
      );
      if (cancelled)
        return {
          source,
          cancelled: true,
          reviewed: byId,
          changed: 0,
          detached: 0,
          conflicts,
          stateChanges: [],
        };
    }
  }
  if (
    !(await approvePull(
      app,
      file.path,
      changes.map((change) => change.card),
      struck,
    ))
  )
    return {
      source,
      cancelled: true,
      reviewed: byId,
      changed: 0,
      detached: 0,
      conflicts,
      stateChanges: [],
    };
  const updated = removeForgeMarkers(
    applyRemoteCards(source, changes, struck, doc.globalTags, options),
    detached,
  );
  if (changes.length || detached.length) {
    const reparsed = parseMarkdown(updated, options);
    validateEdit(doc, reparsed, changes, struck);
    await app.vault.process(file, (current) => {
      if (current !== source)
        throw new Error(
          "The note changed while Anki edits were being reviewed. Retry the pull.",
        );
      return updated;
    });
  }
  return {
    source: updated,
    cancelled: false,
    reviewed: byId,
    changed: changes.length,
    detached: detached.length,
    conflicts,
    stateChanges,
  };
}
