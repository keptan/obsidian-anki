import { scanMarkdown } from "./scanner";
import { type App, TFile } from "obsidian";
import type { AnkiClient } from "./anki";
import type { ParsedCard } from "./domain";

const mediaPattern =
  /!\[\[([^\]|]+\.(?:png|jpe?g|gif|webp|svg|mp3|wav|m4a|ogg|flac))(?:\|[^\]]+)?\]\]|!\[[^\]]*\]\(([^)]+)\)/giu;
function localPath(raw: string) {
  const path = raw.trim().replace(/^<|>$/g, "");
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(path)) return;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export function extractMediaPaths(markdown: string): string[] {
  return [...markdown.matchAll(mediaPattern)].flatMap(
    (match) => localPath(match[1] ?? match[2] ?? "") || [],
  );
}
function base64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function resolveMedia(app: App, file: TFile, link: string): TFile | undefined {
  const cached = app.metadataCache.getFirstLinkpathDest(link, file.path);
  if (cached) return cached;

  // Obsidian's link cache can lag immediately after pasting an attachment.
  // Resolve the literal vault path, then fall back to an unambiguous basename.
  const normalized = link.replace(/^\.\//, "").replaceAll("\\", "/");
  const direct = app.vault.getAbstractFileByPath(normalized);
  if (direct instanceof TFile) return direct;
  const matches = app.vault
    .getFiles()
    .filter((candidate) => candidate.name === normalized.split("/").at(-1));
  return matches.length === 1 ? matches[0] : undefined;
}

async function mediaFilename(asset: TFile, data: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  const hash = Array.from(digest, (n) => n.toString(16).padStart(2, "0")).join(
    "",
  );
  return `forge-${hash}.${asset.extension.toLowerCase()}`;
}

const noteEmbed = /!\[\[([^\]|]+?)(?:\.md)?(?:#([^\]|]+))?(?:\|[^\]]+)?\]\]/giu;

function section(markdown: string, heading?: string) {
  if (!heading) return markdown;
  const headings = scanMarkdown(markdown).lines.flatMap((line) => {
    const match = !line.hidden && /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line.text);
    return match
      ? [{ ...line, level: match[1]!.length, title: match[2]!.trim() }]
      : [];
  });
  const matches = headings.filter(
    (h) => h.title.toLowerCase() === heading.toLowerCase(),
  );
  if (matches.length !== 1)
    throw new Error(`Embedded heading “${heading}” is missing or ambiguous.`);
  const start = matches[0]!;
  const end = headings.find(
    (h) => h.start > start.start && h.level <= start.level,
  );
  return markdown.slice(start.end, end?.start).trim();
}

export async function expandNoteEmbeds(
  app: App,
  file: TFile,
  cards: ParsedCard[],
) {
  const warnings: string[] = [];
  const names = new Map<string, string>();
  const assets = new Map<string, TFile>();
  const expanded: ParsedCard[] = [];

  // Rewrite only the copy used for rendering. Resolve media relative to the
  // note containing each link, including media inside an embedded section.
  async function rewrite(value: string, owner: TFile, expand: boolean) {
    const edits: { start: number; end: number; text: string }[] = [];
    const mediaStarts = new Set<number>();
    for (const match of value.matchAll(mediaPattern)) {
      mediaStarts.add(match.index);
      const raw = match[1] ?? match[2]!;
      const path = localPath(raw);
      if (!path) continue;
      const asset = resolveMedia(app, owner, path);
      if (!asset) throw new Error(`Missing media: ${path}`);
      let name = names.get(asset.path);
      if (!name) {
        name = await mediaFilename(asset, await app.vault.readBinary(asset));
        names.set(asset.path, name);
        assets.set(name, asset);
      }
      const start = match.index + (match[1] ? 3 : match[0].indexOf("](") + 2);
      edits.push({ start, end: start + raw.length, text: name });
    }
    if (expand)
      for (const match of value.matchAll(noteEmbed)) {
        if (mediaStarts.has(match.index)) continue;
        const link = match[1]!;
        const target = app.metadataCache.getFirstLinkpathDest(link, owner.path);
        if (!target) throw new Error(`Missing embedded note: ${link}`);
        if (target.extension !== "md") continue;
        const content = section(await app.vault.cachedRead(target), match[2]);
        edits.push({
          start: match.index,
          end: match.index + match[0].length,
          text: await rewrite(content, target, false),
        });
      }
    for (const { start, end, text } of edits.sort((a, b) => b.start - a.start))
      value = value.slice(0, start) + text + value.slice(end);
    return value;
  }

  for (const card of cards) {
    try {
      expanded.push({
        ...card,
        front: await rewrite(card.front, file, true),
        back: await rewrite(card.back, file, true),
      });
    } catch (error) {
      warnings.push(`Line ${card.range.line}: ${String(error)}`);
    }
  }
  return { cards: expanded, warnings, assets };
}

export async function uploadMedia(
  app: App,
  anki: AnkiClient,
  assets: Map<string, TFile>,
  cards: ParsedCard[],
  warnings: string[],
) {
  const failures = new Set<ParsedCard>();
  const uploaded = new Set<string>();
  for (const card of cards) {
    try {
      for (const name of extractMediaPaths(card.front + "\n" + card.back)) {
        const asset = assets.get(name);
        if (!asset || uploaded.has(name)) continue;
        const data = await app.vault.readBinary(asset);
        if (name !== (await mediaFilename(asset, data)))
          throw new Error(
            `${asset.path} changed during review. Retry the sync.`,
          );
        if ((await anki.storeMediaFile(name, base64(data))) !== name)
          throw new Error(
            `Anki did not store ${asset.path} under the expected name.`,
          );
        uploaded.add(name);
      }
    } catch (error) {
      failures.add(card);
      warnings.push(`Line ${card.range.line}: ${String(error)}`);
    }
  }
  return failures;
}
