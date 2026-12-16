import type { CardSnapshot, ParsedCard, ParsedDocument } from "./domain";
import { assertValidDocument } from "./parser";
import { snapshot } from "./render";

/** An edit must round-trip with the same card order, identities and intended text. */
export function validateEdit(
  before: ParsedDocument,
  after: ParsedDocument,
  changes: { card: ParsedCard; value: CardSnapshot }[] = [],
  strikes: ParsedCard[] = [],
  inserted: string[] = [],
) {
  assertValidDocument(after);
  const removed = new Set(strikes);
  const replacements = new Map(changes.map(({ card, value }) => [card, value]));
  const expected = before.cards.filter((card) => !removed.has(card));
  if (after.cards.length !== expected.length)
    throw new Error(
      "The edit would change the number of flashcards. Check for card syntax in Anki text.",
    );
  let next = 0;
  for (const [index, card] of expected.entries()) {
    const actual = after.cards[index]!;
    const key = card.key ?? inserted[next++];
    const value = replacements.get(card) ?? snapshot(card);
    const tags = [...new Set([...value.tags, ...before.globalTags])].sort();
    if (
      actual.key !== key ||
      actual.kind !== value.kind ||
      actual.front !== value.front ||
      actual.back !== value.back ||
      JSON.stringify(snapshot(actual).tags) !== JSON.stringify(tags)
    )
      throw new Error(
        `The edit would change card identity or text at line ${card.range.line}. Check the Markdown syntax.`,
      );
  }
}
