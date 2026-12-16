import { htmlToMarkdown } from "obsidian";
import type { AnkiClient, AnkiNote } from "./anki";
import type { CardSnapshot, ParsedCard } from "./domain";
import { markdownToAnki, preserveEquivalentMarkdown, snapshot } from "./render";

export interface LegacyMatch {
  index: number;
  note: AnkiNote;
  remote: CardSnapshot;
  changed: boolean;
  matchedBy: "id" | "content";
}

export interface LegacySource {
  vault: string;
  path: string;
  /** Older Source links sometimes contain only the Markdown filename. */
  allowBasename: boolean;
}

const field = (note: AnkiNote, names: string[]) => {
  for (const name of names) {
    const entry = Object.entries(note.fields).find(
      ([key]) => key.toLowerCase() === name.toLowerCase(),
    );
    if (entry) return entry[1].value;
  }
  return undefined;
};

function remoteSnapshot(
  note: AnkiNote,
  card: ParsedCard,
): CardSnapshot | undefined {
  const frontHtml = field(
    note,
    card.kind === "cloze" ? ["Cloze", "Text", "Front"] : ["Front", "Question"],
  );
  const backHtml = card.kind === "cloze" ? "" : field(note, ["Back", "Answer"]);
  if (frontHtml === undefined || backHtml === undefined) return undefined;
  return {
    kind: card.kind,
    front: preserveEquivalentMarkdown(frontHtml, card.front, htmlToMarkdown),
    back:
      card.kind === "cloze"
        ? ""
        : preserveEquivalentMarkdown(backHtml, card.back, htmlToMarkdown),
    tags: [...card.tags].sort(),
  };
}

const comparable = (value: string) =>
  value
    .replace(/<[^>]+>/g, " ")
    .replace(/\{\{c\d+::(.*?)(?:::.*?)?\}\}/g, "$1")
    .replace(/\{\d+:(.*?)\}/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("en-US");

function sameAuthored(a: CardSnapshot, b: CardSnapshot): boolean {
  const canonical = (value: string) =>
    markdownToAnki(value).replace(/\s+/g, " ").trim();
  return (
    canonical(a.front) === canonical(b.front) &&
    canonical(a.back) === canonical(b.back)
  );
}

export function expectedCardCount(card: ParsedCard): number {
  if (card.kind === "reversed") return 2;
  if (card.kind !== "cloze") return 1;
  return new Set([...card.front.matchAll(/\{\{c(\d+)::/g)].map((m) => m[1]))
    .size;
}

function compatible(note: AnkiNote, card: ParsedCard): boolean {
  return (
    note.modelName.startsWith("Obsidian-") &&
    !!note.cards?.length &&
    note.cards.length === expectedCardCount(card) &&
    !!remoteSnapshot(note, card)
  );
}

function fromSource(note: AnkiNote, source: LegacySource): boolean {
  const value = field(note, ["Source"]);
  const link = /obsidian:\/\/open\?[^"'<>\s]+/i.exec(value ?? "")?.[0];
  if (!link) return false;
  try {
    const url = new URL(link.replaceAll("&amp;", "&"));
    const linkedFile = url.searchParams.get("file");
    const basename = source.path.split("/").pop();
    return (
      url.searchParams.get("vault") === source.vault &&
      (linkedFile === source.path ||
        (source.allowBasename && linkedFile === basename))
    );
  } catch {
    return false;
  }
}

function sourceQuery(path: string): string {
  const name = path.split("/").pop() ?? path;
  const encoded = encodeURIComponent(name).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `"Source:*${encoded}*"`;
}

/** Only a legacy ID or a unique, exact content match can adopt review history. */
export async function discoverLegacy(
  client: AnkiClient,
  cards: ParsedCard[],
  legacyDeck?: string,
  source?: LegacySource,
): Promise<LegacyMatch[]> {
  const eligible = cards
    .map((card, index) => ({ card, index }))
    .filter(({ card }) => !card.key);
  if (!eligible.length) return [];
  const ids = [
    ...new Set(
      eligible.flatMap(({ card }) => (card.legacyId ? [card.legacyId] : [])),
    ),
  ];
  if (ids.length !== eligible.filter(({ card }) => card.legacyId).length)
    throw new Error(
      "Several cards have the same numeric Anki ID. Resolve the duplicate before transferring.",
    );
  const notes: AnkiNote[] = [];
  for (let at = 0; at < ids.length; at += 250)
    notes.push(
      ...(await client.notesInfo(ids.slice(at, at + 250))).filter(Boolean),
    );
  const byId = new Map(notes.map((note) => [note.noteId, note]));
  const used = new Set<number>();
  const matches: LegacyMatch[] = [];
  for (const { card, index } of eligible) {
    const note = card.legacyId ? byId.get(card.legacyId) : undefined;
    if (!note || !compatible(note, card) || used.has(note.noteId)) continue;
    const remote = remoteSnapshot(note, card)!;
    matches.push({
      index,
      note,
      remote,
      changed: !sameAuthored(snapshot(card), remote),
      matchedBy: "id",
    });
    used.add(note.noteId);
  }
  if (!eligible.some(({ card }) => !card.legacyId)) return matches;
  const candidateIds = new Set<number>();
  if (legacyDeck) {
    const query = `deck:"${legacyDeck.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    for (const id of await client.findNotes(query)) candidateIds.add(id);
  }
  // Source is on the old note itself, so it still identifies the note after
  // the user moves its cards to another deck.
  if (source)
    for (const id of await client.findNotes(sourceQuery(source.path)))
      candidateIds.add(id);
  const remaining = [...candidateIds].filter(
    (id) => !used.has(id) && !byId.has(id),
  );
  for (let at = 0; at < remaining.length; at += 250)
    notes.push(
      ...(await client.notesInfo(remaining.slice(at, at + 250))).filter(
        Boolean,
      ),
    );
  const candidates = notes.filter(
    (note) =>
      !byId.has(note.noteId) &&
      candidateIds.has(note.noteId) &&
      (!source || fromSource(note, source)),
  );
  for (const { card, index } of eligible) {
    if (matches.some((match) => match.index === index) || card.legacyId)
      continue;
    const possible = candidates.filter(
      (note) =>
        compatible(note, card) &&
        comparable(snapshot(card).front) ===
          comparable(remoteSnapshot(note, card)!.front),
    );
    if (possible.length !== 1) continue;
    const note = possible[0]!;
    // Repeated identical cards are ambiguous even when the remote is unique.
    const localCount = eligible.filter(
      ({ card: other }) =>
        !other.legacyId &&
        compatible(note, other) &&
        comparable(other.front) ===
          comparable(remoteSnapshot(note, other)!.front),
    ).length;
    if (localCount !== 1 || used.has(note.noteId)) continue;
    const remote = remoteSnapshot(note, card)!;
    matches.push({
      index,
      note,
      remote,
      changed: !sameAuthored(snapshot(card), remote),
      matchedBy: "content",
    });
    used.add(note.noteId);
  }
  return matches;
}

export function legacyDeckFromSource(source: string): string | undefined {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source)?.[1];
  const value = /^cards-deck:\s*(.*?)\s*$/im.exec(frontmatter ?? "")?.[1];
  return value?.replace(/^['"]|['"]$/g, "").trim() || undefined;
}

/** Remove only IDs on cards whose adoption succeeded. */
export function removeLegacyIds(
  source: string,
  ids: number[],
  cards: ParsedCard[],
): string {
  const remove = new Set(ids);
  for (const card of [...cards].reverse()) {
    if (!card.key) continue;
    const { start, end } = card.range;
    const body = source.slice(start, end);
    const suffix = source.slice(end);
    // Standalone legacy markers follow the newly inserted Forge marker.
    const standalone =
      /^(\^af-[\w-]+\r?\n)[ \t]*\^(\d{10,16})[ \t]*(?:\r?\n|$)/.exec(suffix);
    if (standalone && remove.has(Number(standalone[2])))
      source =
        source.slice(0, end) +
        standalone[1] +
        suffix.slice(standalone[0].length);
    if (card.legacyId && remove.has(card.legacyId))
      source =
        source.slice(0, start) +
        body.replace(
          new RegExp("[ \\t]+\\^" + card.legacyId + "[ \\t]*(?=\\r?$)", "m"),
          "",
        ) +
        source.slice(end);
  }
  return source;
}
