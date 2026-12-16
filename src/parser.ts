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

function escapedAt(line: string, at: number): boolean {
  let slashes = 0;
  for (let i = at - 1; i >= 0 && line[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

function maskInlineMarkdown(line: string, maskMath = true): string {
  const masked = [...line];
  const hide = (start: number, end: number) => {
    for (let i = start; i < end; i++) masked[i] = " ";
  };
  for (let index = 0; index < line.length;) {
    if (line.startsWith("<!--", index)) {
      const end = line.indexOf("-->", index + 4);
      hide(index, end >= 0 ? end + 3 : line.length);
      if (end < 0) break;
      index = end + 3;
      continue;
    }
    if (line[index] === "`") {
      const delimiter = /^`+/.exec(line.slice(index))![0];
      const end = line.indexOf(delimiter, index + delimiter.length);
      hide(index, end >= 0 ? end + delimiter.length : line.length);
      if (end < 0) break;
      index = end + delimiter.length;
      continue;
    }
    if (maskMath && line[index] === "$" && !escapedAt(line, index)) {
      const delimiter = line[index + 1] === "$" ? "$$" : "$";
      const end = line.indexOf(delimiter, index + delimiter.length);
      hide(index, end >= 0 ? end + delimiter.length : line.length);
      if (end < 0) break;
      index = end + delimiter.length;
      continue;
    }
    index++;
  }
  return masked.join("");
}

function displayMathDelimiters(line: string): number {
  const visible = maskInlineMarkdown(line, false);
  let count = 0;
  for (let i = 0; i < visible.length - 1; i++)
    if (visible.startsWith("$$", i) && !escapedAt(visible, i)) {
      count++;
      i++;
    }
  return count;
}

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
  while (index < line.length) {
    const char = line[index]!;
    if (char === "`") {
      const run = /^`+/.exec(line.slice(index))![0];
      const end = line.indexOf(run, index + run.length);
      if (end < 0) {
        output += line.slice(index);
        break;
      }
      output += line.slice(index, end + run.length);
      index = end + run.length;
      continue;
    }
    if (char === "$" && !escapedAt(line, index)) {
      const delimiter = line[index + 1] === "$" ? "$$" : "$";
      let end = index + delimiter.length;
      while ((end = line.indexOf(delimiter, end)) >= 0 && escapedAt(line, end))
        end += delimiter.length;
      if (end < 0) {
        output += line.slice(index);
        break;
      }
      output += line.slice(index, end + delimiter.length);
      index = end + delimiter.length;
      continue;
    }
    if (line.startsWith("==", index)) {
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
    if (char === "{" && !escapedAt(line, index)) {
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

function markerAheadBeforeCard(
  lines: string[],
  start: number,
  options: ParserOptions,
): boolean {
  let comment = false;
  let fence: string | undefined;
  let displayMath = false;
  for (let index = start; index < lines.length; index++) {
    const line = (lines[index] ?? "").replace(/\r?\n$/, "");
    if (comment) {
      if (line.includes("-->")) comment = false;
      continue;
    }
    if (fence) {
      const closing = line.trim().match(/^(`{3,}|~{3,})/)?.[1];
      if (closing && closing[0] === fence[0] && closing.length >= fence.length)
        fence = undefined;
      continue;
    }
    const delimiters = displayMathDelimiters(line);
    if (displayMath) {
      if (delimiters % 2 === 1) displayMath = false;
      continue;
    }
    if (stableMarker.test(line) || /^\s*\^\d{10,16}\s*$/.test(line)) return true;
    const commentAt = line.indexOf("<!--");
    if (commentAt >= 0 && line.indexOf("-->", commentAt + 4) < 0) {
      comment = true;
      continue;
    }
    const opening = line.trim().match(/^(`{3,}|~{3,})/)?.[1];
    if (opening) {
      fence = opening;
      continue;
    }
    if (delimiters % 2 === 1) {
      displayMath = true;
      continue;
    }
    if (!line.trim()) continue;
    const text = splitTags(line).text;
    if (
      /^ {0,3}#{1,6}\s/.test(line) ||
      cardTag(line, options) ||
      inline(text, options) ||
      cloze(text)
    )
      return false;
  }
  return false;
}

export function parseMarkdown(
  source: string,
  overrides: Partial<ParserOptions> = {},
): ParsedDocument {
  const options = { ...defaults, ...overrides };
  const lines = source.split(/(?<=\n)/);
  const cards: ParsedCard[] = [];
  const diagnostics: ParsedDocument["diagnostics"] = [];
  const headings: { level: number; title: string }[] = [];
  let offset = 0;
  let fence: string | undefined;
  let deck: string | undefined;
  let globalTags: string[] = [];
  let inFrontmatter = false;
  let frontmatterStart = 0;
  let consumedUntil = -1;
  let displayMath = false;
  let displayMathStart = 0;
  let fenceStart = 0;
  let htmlComment = false;
  let htmlCommentStart = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const line = raw.replace(/\r?\n$/, "");
    const trimmed = line.trim();
    if (i === 0 && trimmed === "---") {
      inFrontmatter = true;
      frontmatterStart = 1;
      offset += raw.length;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === "---") inFrontmatter = false;
      else if (/^anki-deck\s*:/i.test(line))
        deck = line.slice(line.indexOf(":") + 1).trim();
      else if (/^tags\s*:/i.test(line))
        globalTags = frontmatterTags(line.slice(line.indexOf(":") + 1));
      offset += raw.length;
      continue;
    }
    if (htmlComment) {
      if (line.includes("-->")) htmlComment = false;
      offset += raw.length;
      continue;
    }
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const token = fenceMatch[1]!;
      fence = fence
        ? token[0] === fence[0] && token.length >= fence.length
          ? undefined
          : fence
        : token;
      if (fence === token) fenceStart = i + 1;
      offset += raw.length;
      continue;
    }
    if (fence) {
      offset += raw.length;
      continue;
    }
    const commentAt = line.indexOf("<!--");
    if (!displayMath && commentAt >= 0 && line.indexOf("-->", commentAt + 4) < 0) {
      htmlComment = true;
      htmlCommentStart = i + 1;
    }
    const displayDelimiters = displayMathDelimiters(line);
    if (displayMath) {
      if (displayDelimiters % 2 === 1) displayMath = false;
      offset += raw.length;
      continue;
    }
    if (displayDelimiters % 2 === 1) {
      displayMath = true;
      displayMathStart = i + 1;
    }
    if (/^~~[\s\S]+~~$/.test(trimmed)) {
      offset += raw.length;
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      const level = heading[1]!.length;
      headings.splice(level - 1);
      headings[level - 1] = {
        level,
        title: heading[2]!.replace(/\s+#[\w/-]+\s*$/, ""),
      };
    }

    if (i <= consumedUntil) {
      offset += raw.length;
      continue;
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
    let rangeEnd = offset + raw.length;
    let markerOffset = rangeEnd;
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
        let answerDisplayMath = false;
        let answerFence: string | undefined;
        let answerComment = false;
        let answerMathStart = 0;
        let answerFenceStart = 0;
        if (mode !== "spaced")
          for (let j = i + 1; j < lines.length; j++) {
            const nextLine = (lines[j] ?? "").replace(/\r?\n$/, "");
            const nextText = splitTags(nextLine).text;
            const commentAt = nextLine.indexOf("<!--");
            const startsComment = !answerFence && !answerDisplayMath && commentAt >= 0 && nextLine.indexOf("-->", commentAt + 4) < 0;
            const inComment = answerComment || startsComment;
            const mathDelimiters = inComment ? 0 : displayMathDelimiters(nextLine);
            const isDisplayMath = answerDisplayMath || mathDelimiters > 0;
            const fenceMatch = inComment ? null : nextLine.trim().match(/^(`{3,}|~{3,})/);
            const inCodeFence = Boolean(answerFence || fenceMatch);
            if (
              !inComment &&
              !isDisplayMath &&
              !inCodeFence &&
              ((!nextLine.trim() &&
                !markerAheadBeforeCard(lines, j + 1, options)) ||
                stableMarker.test(nextLine) ||
                /^\s*\^\d{10,16}\s*$/.test(nextLine) ||
                /^ {0,3}#{1,6}\s/.test(nextLine) ||
                cardTag(nextLine, options) ||
                inline(nextText, options) ||
                cloze(nextText))
            )
              break;
            answer.push(nextLine);
            rangeEnd += (lines[j] ?? "").length;
            markerOffset = rangeEnd;
            consumedUntil = j;
            if (answerComment && nextLine.includes("-->")) answerComment = false;
            else if (startsComment) answerComment = true;
            if (mathDelimiters % 2 === 1)
              answerDisplayMath = !answerDisplayMath;
            if (mathDelimiters % 2 === 1 && answerDisplayMath)
              answerMathStart = j + 1;
            if (fenceMatch) {
              const token = fenceMatch[1]!;
              answerFence = answerFence
                ? token[0] === answerFence[0] &&
                  token.length >= answerFence.length
                  ? undefined
                  : answerFence
                : token;
              if (answerFence === token) answerFenceStart = j + 1;
            }
          }
        if (answerDisplayMath)
          diagnostics.push({
            line: answerMathStart,
            message: "Unterminated display math in card answer",
          });
        if (answerFence)
          diagnostics.push({
            line: answerFenceStart,
            message: "Unterminated code fence in card answer",
          });
        if (answerComment)
          diagnostics.push({
            line: i + 1,
            message: "Unterminated HTML comment in card answer",
          });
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
            mode === "spaced" ? "Review complete" :
              answerMarker ? answerText.slice(0, answerMarker.index).trimEnd() : answerText,
        };
      }
    } else {
      const parsedInline = inline(tagData.text, options);
      const parsedCloze = parsedInline ? undefined : cloze(tagData.text);
      if (parsedInline) {
        candidate = parsedInline;
        // An inline answer may begin (or contain) a display-math block whose
        // closing delimiter is on a later line. Keep that entire block in the
        // card so its Forge marker is placed after the closing `$$`, not
        // inside the equation.
        let answerDisplayMath = displayMathDelimiters(parsedInline.back) % 2 === 1;
        if (answerDisplayMath) {
          const answer = [parsedInline.back];
          const answerMathStart = i + 1;
          for (let j = i + 1; j < lines.length; j++) {
            const nextLine = (lines[j] ?? "").replace(/\r?\n$/, "");
            answer.push(nextLine);
            rangeEnd += (lines[j] ?? "").length;
            markerOffset = rangeEnd;
            consumedUntil = j;
            const delimiters = displayMathDelimiters(nextLine);
            if (delimiters % 2 === 1) answerDisplayMath = false;
            if (!answerDisplayMath) break;
          }
          candidate.back = answer.join("\n").trim();
          if (answerDisplayMath)
            diagnostics.push({
              line: answerMathStart,
              message: "Unterminated display math in inline card answer",
            });
        }
      } else if (parsedCloze)
        candidate = { kind: "cloze", front: parsedCloze, back: "" };
      if (parsedCloze && !parsedInline) sourceStyle = "cloze";
    }
    if (candidate) {
      const markerLine = consumedUntil >= i ? consumedUntil + 1 : i + 1;
      const next = (lines[markerLine] ?? "").trim();
      const marker = stableMarker.exec(next);
      const oldMarker = inlineLegacy?.[1] ?? answerLegacy ?? /^\^(\d{10,16})$/.exec(next)?.[1];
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
        markerOffset,
        sourceStyle,
        sourceTag,
      });
    }
    offset += raw.length;
  }
  if (inFrontmatter)
    diagnostics.push({
      line: frontmatterStart,
      message: "Unterminated YAML frontmatter",
    });
  if (fence)
    diagnostics.push({ line: fenceStart, message: "Unterminated code fence" });
  if (displayMath)
    diagnostics.push({
      line: displayMathStart,
      message: "Unterminated display math",
    });
  if (htmlComment)
    diagnostics.push({
      line: htmlCommentStart,
      message: "Unterminated HTML comment",
    });
  return { cards, deck, globalTags, diagnostics };
}

export function assertValidDocument(doc: ParsedDocument): void {
  if (doc.diagnostics.length)
    throw new Error(
      doc.diagnostics.map((item) => `Line ${item.line}: ${item.message}`).join("; "),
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
