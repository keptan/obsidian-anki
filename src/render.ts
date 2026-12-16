import { escapedAt } from "./scanner";
import MarkdownIt from "markdown-it";
import hljs from "highlight.js/lib/common";
import type { CardSnapshot, ParsedCard } from "./domain";

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const md: MarkdownIt = new MarkdownIt({
  html: false,
  breaks: true,
  linkify: true,
  highlight(code: string, language: string): string {
    if (language && hljs.getLanguage(language))
      return `<pre><code class="hljs language-${language}">${hljs.highlight(code, { language }).value}</code></pre>`;
    return `<pre><code>${escapeHtml(code)}</code></pre>`;
  },
});
const RENDER_VERSION = 7;
const mediaName = (path: string) => {
  const unwrapped = path.replace(/^<|>$/g, "");
  let decoded = unwrapped;
  try {
    decoded = decodeURIComponent(unwrapped);
  } catch {
    // A literal percent sign is a valid character in a vault filename.
  }
  return (decoded.split("/").pop() ?? decoded).toLocaleLowerCase("en-US");
};
export function snapshot(card: ParsedCard): CardSnapshot {
  return {
    kind: card.kind,
    front: card.front,
    back: card.back,
    tags: [...card.tags].sort(),
  };
}

/** Preserve offsets while hiding Markdown code from math substitutions. */
function maskCode(value: string): string {
  const masked = value.split("");
  const hasClosingRun = (after: number, length: number) => {
    for (let at = value.indexOf("`", after); at >= 0; at = value.indexOf("`", at)) {
      const run = /^`+/.exec(value.slice(at))![0].length;
      if (run === length) return true;
      at += run;
    }
    return false;
  };
  const lines = value.split(/(?<=\n)/);
  let offset = 0;
  let fence: string | undefined;
  let inlineRun: number | undefined;
  for (const raw of lines) {
    const line = raw.replace(/\r?\n$/, "");
    const fenceMatch = inlineRun ? null : /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence || fenceMatch) {
      for (let i = offset; i < offset + line.length; i++) masked[i] = " ";
      const token = fenceMatch?.[1];
      if (fence && token && token[0] === fence[0] && token.length >= fence.length)
        fence = undefined;
      else if (!fence) fence = token;
      offset += raw.length;
      continue;
    }
    for (let i = 0; i < line.length;) {
      if (line[i] !== "`") {
        if (inlineRun)
          masked[offset + i] = " ";
        i++;
        continue;
      }
      const run = /^`+/.exec(line.slice(i))![0].length;
      if (!inlineRun && !hasClosingRun(offset + i + run, run)) {
        i += run;
        continue;
      }
      if (!inlineRun || inlineRun === run) {
        inlineRun = inlineRun ? undefined : run;
      }
      for (let j = i; j < i + run; j++) masked[offset + j] = " ";
      i += run;
    }
    offset += raw.length;
  }
  return masked.join("");
}

function replaceMathOutsideCode(value: string, displayMath: string[], tokenPrefix: string): string {
  const visible = maskCode(value);
  let result = "";
  let cursor = 0;
  for (const match of visible.matchAll(/\$\$([\s\S]+?)\$\$/g)) {
    const start = match.index;
    const end = start + match[0].length;
    if (escapedAt(value, start) || escapedAt(value, end - 2)) continue;
    result += value.slice(cursor, start);
    const token = `${tokenPrefix}${displayMath.length}TOKEN`;
    displayMath.push(value.slice(start + 2, end - 2));
    result += `\n\n${token}\n\n`;
    cursor = end;
  }
  result += value.slice(cursor);

  const inlineVisible = maskCode(result);
  value = result;
  result = "";
  cursor = 0;
  for (const match of inlineVisible.matchAll(/(^|[^$])\$([^\n$]+?)\$/g)) {
    const start = match.index + match[1]!.length;
    const end = match.index + match[0].length;
    if (escapedAt(value, start) || escapedAt(value, end - 1)) continue;
    result += value.slice(cursor, start) + `\\\\(${value.slice(start + 1, end - 1)}\\\\)`;
    cursor = end;
  }
  return result + value.slice(cursor);
}
export function markdownToAnki(value: string): string {
  const displayMath: string[] = [];
  let displayMathToken = "ANKIFORGEDISPLAYMATH";
  while (value.includes(displayMathToken)) displayMathToken += "X";
  const expanded = value
    .replace(
      /!\[\[([^\]|]+\.(?:mp3|wav|m4a|ogg|flac))(?:\|[^\]]+)?\]\]/gi,
      (_m, path: string) => `[sound:${mediaName(path)}]`,
    )
    .replace(
      /!\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g,
      (_m, path: string) => `![](${mediaName(path)})`,
    )
    .replace(
      /!\[([^\]]*)\]\(([^)]+)\)/g,
      (_m, alt: string, path: string) =>
        /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(path.replace(/^<|>$/g, ""))
          ? `![${alt}](${path})`
          : `![${alt}](${encodeURI(mediaName(path))})`,
    )
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "[$2]($1)")
    .replace(/\[\[([^\]]+)\]\]/g, "[$1]($1)");
  // Keep display math out of markdown-it while it applies `breaks: true`.
  // Code spans and fences are excluded from math conversion.
  const withMath = replaceMathOutsideCode(expanded, displayMath, displayMathToken);
  return md
    .render(withMath)
    .replace(
      new RegExp(`<p>${displayMathToken}(\\d+)TOKEN<\\/p>\\n?`, "g"),
      (_match, index: string) =>
        `<div>\\[${escapeHtml(displayMath[Number(index)] ?? "")}\\]</div>\n`,
    );
}
export function preserveEquivalentMarkdown(
  remoteHtml: string,
  originalMarkdown: string,
  htmlToMarkdown: (html: string) => string,
): string {
  const remoteMarkdown = htmlToMarkdown(remoteHtml).trim();
  const renderedMarkdown = htmlToMarkdown(
    markdownToAnki(originalMarkdown),
  ).trim();
  const canonical = (value: string) =>
    value
      .replaceAll("\r\n", "\n")
      .replace(
        /\\\[([\s\S]*?)\\\]/g,
        (_match, body: string) =>
          `\\[${body.replace(/[ \t]*\n[ \t]*/g, "")}\\]`,
      )
      .replace(
        /\$\$([\s\S]*?)\$\$/g,
        (_match, body: string) =>
          `\\[${body.replace(/[ \t]*\n[ \t]*/g, "")}\\]`,
      )
      .trim();
  if (canonical(remoteMarkdown) === canonical(renderedMarkdown))
    return originalMarkdown;
  const converted = remoteMarkdown
    .replace(
      /\\\[([\s\S]*?)\\\]/g,
      (_match, body: string) => `$$\n${body.trim()}\n$$`,
    )
    .replace(/\\\(([^\n]*?)\\\)/g, (_match, body: string) => `$${body}$`);
  const originalBlocks = [
    ...originalMarkdown.matchAll(/\$\$([\s\S]*?)\$\$/g),
  ];
  const used = new Set<number>();
  const whitespaceSensitiveArguments = (body: string) =>
    [...body.matchAll(/\\(?:text|operatorname|mbox|textrm|textsf|texttt)\s*\{([^{}]*)\}/g)].map(
      (match) => (match[1] ?? "").replace(/\s+/g, " ").trim(),
    );
  const equivalentMath = (left: string, right: string) =>
    left.replace(/\s+/g, "") === right.replace(/\s+/g, "") &&
    JSON.stringify(whitespaceSensitiveArguments(left)) ===
      JSON.stringify(whitespaceSensitiveArguments(right));
  return converted.replace(/\$\$([\s\S]*?)\$\$/g, (block, body: string) => {
    const match = originalBlocks.findIndex(
      (item, index) =>
        !used.has(index) && equivalentMath(item[1] ?? "", body),
    );
    if (match < 0) return block;
    used.add(match);
    return originalBlocks[match]![0];
  });
}
export function renderCard(card: ParsedCard, sourceLink: string) {
  const context = card.context.join(" › ");
  const extra = [context, `[Open source note](${sourceLink})`]
    .filter(Boolean)
    .join("\n\n");
  const common = {
    Extra: markdownToAnki(extra),
    ForgeKey: card.key ?? "",
  };
  return card.kind === "cloze"
    ? { Cloze: markdownToAnki(card.front), ...common }
    : {
        Front: markdownToAnki(card.front),
        Back: markdownToAnki(card.back),
        ...common,
      };
}

export function fingerprint(card: ParsedCard): string {
  const stable = JSON.stringify({
    renderVersion: RENDER_VERSION,
    kind: card.kind,
    front: card.front,
    back: card.back,
    tags: [...card.tags].sort(),
    context: card.context,
  });
  let hash = 2166136261;
  for (let i = 0; i < stable.length; i++) {
    hash ^= stable.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
