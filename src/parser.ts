import { escapedAt, maskInlineMarkdown, scanMarkdown } from "./scanner";
import type { CardKind, ParsedCard, ParsedDocument } from "./domain";
import { duplicateCardKeys } from "./markdown-edits";

export interface ParserOptions {
  cardTag: string;
  inlineSeparator: string;
  reverseSeparator: string;
  context: boolean;
}
const defaults: ParserOptions = {
  cardTag: "card",
  inlineSeparator: "::",
  reverseSeparator: ":::",
  context: true,
};

const stableMarker = /^\s*\^(af-[a-zA-Z0-9_-]+)\s*$/;
const legacyMarker = /(?:^|\s)\^(\d{10,16})\s*$/;
const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function cardTag(line: string, options: ParserOptions): RegExpExecArray | null {
  return new RegExp(
    `(?:^|\\s)#${escapeRegExp(options.cardTag)}(?:[/-](reverse|spaced))?(?=\\s|$)`,
    "iu",
  ).exec(maskInlineMarkdown(line));
}

function splitTags(text: string): { text: string; tags: string[] } {
  const tags: string[] = [];
  const masked = maskInlineMarkdown(text);
  const ranges = [...masked.matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]+)/gu)].map(
    (match) => {
      tags.push(match[1]!.replaceAll("/", "::"));
      return [match.index, match.index + match[0].length] as const;
    },
  );
  let clean = text;
  for (const [start, end] of ranges.reverse())
    clean = clean.slice(0, start) + clean.slice(end);
  clean = clean.trim();
  return { text: clean, tags };
}

function frontmatterTags(value: string): string[] {
  const trimmed = value.trim();
  const entries =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1).split(",")
      : trimmed.split(/\s+/);
  return entries
    .map((tag) =>
      tag
        .trim()
        .replace(/^['"]|['"]$/g, "")
        .replace(/^#/, ""),
    )
    .filter(Boolean)
    .map((tag) => tag.replaceAll("/", "::"));
}

function inline(
  line: string,
  options: ParserOptions,
): { kind: CardKind; front: string; back: string } | undefined {
  const searchable = maskInlineMarkdown(line);
  const reverseAt = searchable.indexOf(options.reverseSeparator);
  const normalAt = searchable.indexOf(options.inlineSeparator);
  const reversed = reverseAt >= 0 && (normalAt < 0 || reverseAt === normalAt);
  const at = reversed ? reverseAt : normalAt;
  const separator = reversed
    ? options.reverseSeparator
    : options.inlineSeparator;
  if (at <= 0) return;
  const front = line.slice(0, at).trim();
  const back = line.slice(at + separator.length).trim();
  if (!front || !back) return;
  return { kind: reversed ? "reversed" : "basic", front, back };
}

function cloze(line: string): string | undefined {
  let found = false;
  let output = "";
  let index = 0;
  const visible = maskInlineMarkdown(line);
  while (index < line.length) {
    const char = line[index]!;
    if (visible.startsWith("==", index)) {
      const end = line.indexOf("==", index + 2);
      if (end >= 0) {
        const body = line.slice(index + 2, end);
        if (body) {
          output += `{{c1::${body}}}`;
          found = true;
          index = end + 2;
          continue;
        }
      }
    }
    if (visible[index] === "{" && !escapedAt(line, index)) {
      const end = line.indexOf("}", index + 1);
      if (end >= 0) {
        const body = line.slice(index + 1, end);
        const numbered = /^(\d+):(.*)$/.exec(body);
        const content = numbered?.[2] ?? body;
        if (content && !content.includes("{")) {
          output += `{{c${numbered?.[1] ?? "1"}::${content}}}`;
          found = true;
          index = end + 1;
          continue;
        }
      }
    }
    output += char;
    index++;
  }
  return found ? output : undefined;
}

function answerBoundaries(
  lines: ReturnType<typeof scanMarkdown>["lines"],
  options: ParserOptions,
) {
  // A blank line is internal to a tagged card only when its marker is ahead.
  const stops = new Set<number>();
  let markerAhead = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const { text, hidden } = lines[i]!;
    if (hidden) continue;
    if (stableMarker.test(text) || /^\s*\^\d{10,16}\s*$/.test(text)) {
      markerAhead = true;
      stops.add(i);
    } else if (!text.trim()) {
      if (!markerAhead) stops.add(i);
    } else {
      const clean = splitTags(text).text;
      if (
        /^ {0,3}#{1,6}\s/.test(text) ||
        cardTag(text, options) ||
        inline(clean, options) ||
        cloze(clean)
      ) {
        markerAhead = false;
        stops.add(i);
      }
    }
  }
  return stops;
}

export function parseMarkdown(
  source: string,
  overrides: Partial<ParserOptions> = {},
): ParsedDocument {
  const options = { ...defaults, ...overrides };
  const { lines, unclosed } = scanMarkdown(source);
  const stops = answerBoundaries(lines, options);
  const cards: ParsedCard[] = [];
  const diagnostics: ParsedDocument["diagnostics"] = [];
  const headings: { level: number; title: string }[] = [];
  let deck: string | undefined;
  let globalTags: string[] = [];
  let consumedUntil = -1;

  for (let i = 0; i < lines.length; i++) {
    const row = lines[i]!;
    const { text: line, start: offset } = row;
    if (row.inside === "YAML frontmatter") {
      if (/^anki-deck\s*:/i.test(line))
        deck = line.slice(line.indexOf(":") + 1).trim();
      else if (/^tags\s*:/i.test(line))
        globalTags = frontmatterTags(line.slice(line.indexOf(":") + 1));
    }
    if (row.hidden || i <= consumedUntil) continue;
    const heading = line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      const level = heading[1]!.length;
      headings.splice(level - 1);
      headings[level - 1] = {
        level,
        title: heading[2]!.replace(/\s+#[\w/-]+\s*$/, ""),
      };
    }

    const inlineLegacy = legacyMarker.exec(line);
    const cleanLine = inlineLegacy
      ? line.slice(0, inlineLegacy.index).trimEnd()
      : line;
    const tagged = cardTag(cleanLine, options);
    const tagData = splitTags(cleanLine);
    let candidate:
      | Omit<
          ParsedCard,
          | "range"
          | "markerOffset"
          | "tags"
          | "context"
          | "sourceStyle"
          | "sourceTag"
        >
      | undefined;
    let rangeEnd = row.end;
    let sourceStyle: ParsedCard["sourceStyle"] = "inline";
    let sourceTag: string | undefined = `#${options.cardTag}`;
    let answerLegacy: string | undefined;
    if (tagged) {
      sourceStyle = "tagged";
      sourceTag = tagged[0].trim();
      const mode = tagged[1]?.toLowerCase();
      const before = cleanLine.slice(0, tagged.index).trim();
      if (!before)
        diagnostics.push({ line: i + 1, message: "Card tag has no prompt" });
      else {
        const answer: string[] = [];
        if (mode !== "spaced")
          for (let j = i + 1; j < lines.length && !stops.has(j); j++) {
            answer.push(lines[j]!.text);
            rangeEnd = lines[j]!.end;
            consumedUntil = j;
          }
        const answerText = answer.join("\n").trim();
        const answerMarker = legacyMarker.exec(answerText);
        answerLegacy = answerMarker?.[1];
        candidate = {
          kind:
            mode === "reverse"
              ? "reversed"
              : mode === "spaced"
                ? "spaced"
                : "basic",
          front: before,
          back:
            mode === "spaced"
              ? "Review complete"
              : answerMarker
                ? answerText.slice(0, answerMarker.index).trimEnd()
                : answerText,
        };
      }
    } else {
      const parsedInline = inline(tagData.text, options);
      const parsedCloze = parsedInline ? undefined : cloze(tagData.text);
      if (parsedInline) {
        candidate = parsedInline;
        if (row.opensMath) {
          const answer = [parsedInline.back];
          for (let j = i + 1; lines[j]?.inside === "display math"; j++) {
            answer.push(lines[j]!.text);
            rangeEnd = lines[j]!.end;
            consumedUntil = j;
          }
          candidate.back = answer.join("\n").trim();
        }
      } else if (parsedCloze)
        candidate = { kind: "cloze", front: parsedCloze, back: "" };
      if (parsedCloze && !parsedInline) sourceStyle = "cloze";
    }
    if (candidate) {
      const markerLine = consumedUntil >= i ? consumedUntil + 1 : i + 1;
      const next = lines[markerLine]?.text.trim() ?? "";
      const marker = stableMarker.exec(next);
      const oldMarker =
        inlineLegacy?.[1] ?? answerLegacy ?? /^\^(\d{10,16})$/.exec(next)?.[1];
      const context = options.context
        ? headings.filter(Boolean).map((h) => h.title)
        : [];
      cards.push({
        ...candidate,
        key: marker?.[1]?.slice(3),
        legacyId: oldMarker ? Number(oldMarker) : undefined,
        tags: [
          ...new Set([
            ...globalTags,
            ...tagData.tags.filter(
              (t) =>
                !new RegExp(
                  `^${escapeRegExp(options.cardTag)}(?:[/-](?:reverse|spaced))?$`,
                  "i",
                ).test(t),
            ),
          ]),
        ],
        context,
        range: { start: offset, end: rangeEnd, line: i + 1 },
        markerOffset: rangeEnd,
        sourceStyle,
        sourceTag,
      });
    }
  }
  if (unclosed) {
    const start = lines[unclosed.index]!.start;
    const inAnswer = cards.some(
      (card) => card.range.start <= start && start < card.range.end,
    );
    diagnostics.push({
      line: unclosed.index + 1,
      message: `Unterminated ${unclosed.name}${inAnswer ? " in card answer" : ""}`,
    });
  }
  return { cards, deck, globalTags, diagnostics };
}

export function assertValidDocument(doc: ParsedDocument): void {
  if (doc.diagnostics.length)
    throw new Error(
      doc.diagnostics
        .map((item) => `Line ${item.line}: ${item.message}`)
        .join("; "),
    );
  const duplicateKeys = duplicateCardKeys(doc.cards);
  if (duplicateKeys.length)
    throw new Error(
      `Duplicate Forge key${duplicateKeys.length === 1 ? "" : "s"}: ${duplicateKeys.join(", ")}. Give each card its own ^af-… line.`,
    );
}

export {
  findForgeMarkers,
  insertMarkers,
  duplicateCardKeys,
  serializeSnapshot,
  applyRemoteCards,
  removeForgeMarkers,
  separateInlineForgeMarkers,
} from "./markdown-edits";
