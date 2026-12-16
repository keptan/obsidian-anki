import { scanMarkdown } from "./scanner";
import type { CardSnapshot, ParsedCard } from "./domain";

/** Marker presence is checked independently of card parsing before deletion. */
export function findForgeMarkers(source: string): Set<string> {
  return new Set(
    [...source.matchAll(/^[ \t]*\^af-([a-zA-Z0-9_-]+)[ \t]*\r?$/gm)].map(
      (match) => match[1]!,
    ),
  );
}

export function insertMarkers(
  source: string,
  cards: ParsedCard[],
  makeKey: () => string,
): { source: string; keys: string[] } {
  const missing = cards
    .filter((c) => !c.key)
    .map((card) => ({ card, key: makeKey() }));
  const keys = missing.map((item) => item.key);
  for (const { card, key } of missing.sort(
    (a, b) => b.card.markerOffset - a.card.markerOffset,
  )) {
    const prefix =
      card.markerOffset > 0 && source[card.markerOffset - 1] !== "\n"
        ? "\n"
        : "";
    source =
      source.slice(0, card.markerOffset) +
      `${prefix}^af-${key}\n` +
      source.slice(card.markerOffset);
  }
  return { source, keys };
}

export function duplicateCardKeys(cards: ParsedCard[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const card of cards)
    if (card.key && seen.has(card.key)) duplicates.add(card.key);
    else if (card.key) seen.add(card.key);
  return [...duplicates];
}

export function serializeSnapshot(
  value: CardSnapshot,
  card?: ParsedCard,
  options: Partial<import("./parser").ParserOptions> = {},
): string {
  const tags = value.tags.length
    ? ` ${value.tags.map((tag) => `#${tag.replaceAll("::", "/")}`).join(" ")}`
    : "";
  if (value.kind === "cloze")
    return value.front.replace(/\{\{c(\d+)::(.+?)\}\}/g, "{$1:$2}") + tags;
  if (card?.sourceStyle === "tagged") {
    const tag =
      card.sourceTag ??
      `#card${value.kind === "reversed" ? "-reverse" : value.kind === "spaced" ? "-spaced" : ""}`;
    return `${value.front} ${tag}${tags}${value.kind === "spaced" || !value.back ? "" : `\n${value.back}`}`;
  }
  if (card?.sourceStyle === "inline" && value.back.includes("\n")) {
    const tag = `${card.sourceTag ?? "#card"}${value.kind === "reversed" ? "-reverse" : ""}`;
    return `${value.front} ${tag}${tags}\n${value.back}`;
  }
  if (value.kind === "spaced") return `${value.front} #card-spaced${tags}`;
  return `${value.front}${value.kind === "reversed" ? (options.reverseSeparator ?? ":::") : (options.inlineSeparator ?? "::")}${value.back}${tags}`;
}

export function applyRemoteCards(
  source: string,
  changes: { card: ParsedCard; value: CardSnapshot }[],
  strikes: ParsedCard[] = [],
  inheritedTags: string[] = [],
  options: Partial<import("./parser").ParserOptions> = {},
): string {
  const inherited = new Set(inheritedTags);
  const edits = changes.map(({ card, value }) => {
    const original = source.slice(card.range.start, card.range.end);
    let replacement = serializeSnapshot(
      { ...value, tags: value.tags.filter((tag) => !inherited.has(tag)) },
      card,
      options,
    );
    if (card.legacyId && original.includes(`^${card.legacyId}`))
      replacement = replacement.replace(
        /^.*/,
        (line) => `${line} ^${card.legacyId}`,
      );
    return {
      card,
      replacement: replacement + (original.match(/\r?\n$/)?.[0] ?? ""),
    };
  });
  for (const card of strikes) {
    const original = source.slice(card.range.start, card.range.end);
    const replacement = original
      .split(/(?<=\n)/)
      .map((part) => {
        const newline = part.endsWith("\n") ? "\n" : "";
        const text = part.replace(/\r?\n$/, "");
        return text.trim() ? `~~${text}~~${newline}` : part;
      })
      .join("");
    edits.push({ card, replacement });
  }
  for (const { card, replacement } of edits.sort(
    (a, b) => b.card.range.start - a.card.range.start,
  ))
    source =
      source.slice(0, card.range.start) +
      replacement +
      source.slice(card.range.end);
  return source;
}

export function removeForgeMarkers(source: string, keys: string[]): string {
  if (!keys.length) return source;
  const remove = new Set(keys);
  return scanMarkdown(source)
    .lines.map(({ start, end, text, hidden }) => {
      const key = !hidden && /^[ \t]*\^af-([\w-]+)[ \t]*$/.exec(text)?.[1];
      return key && remove.has(key) ? "" : source.slice(start, end);
    })
    .join("");
}

/** Repairs block IDs produced by the early no-final-newline bug. */
export function separateInlineForgeMarkers(
  source: string,
  cards?: ParsedCard[],
): string {
  const ends =
    cards &&
    new Set(cards.filter((card) => !card.key).map((card) => card.range.end));
  return scanMarkdown(source)
    .lines.map(({ start, end, hidden }) => {
      const raw = source.slice(start, end);
      if (hidden || (ends && !ends.has(end))) return raw;
      return raw.replace(/(\S)\^(af-[a-zA-Z0-9_-]+)[ \t]*(?=\r?$)/m, "$1\n^$2");
    })
    .join("");
}
