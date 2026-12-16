import { describe, expect, it } from "vitest";
import { parseMarkdown } from "../src/parser";
import { markdownToAnki } from "../src/render";
import { expandNoteEmbeds, uploadMedia } from "../src/media";

describe("note embed preparation", () => {
  it("expands a copy while preserving the authored card", async () => {
    const cards = parseMarkdown("Q::![[Answer]]\n^af-key\n").cards;
    const app = {
      metadataCache: {
        getFirstLinkpathDest: () => ({ extension: "md" }),
      },
      vault: { cachedRead: async () => "Expanded answer" },
    };

    const prepared = await expandNoteEmbeds(
      app as never,
      { path: "note.md" } as never,
      cards,
    );

    expect(cards[0]?.back).toBe("![[Answer]]");
    expect(prepared.cards[0]?.back).toBe("Expanded answer");
    expect(prepared.warnings).toEqual([]);
  });
});

it("isolates missing sections and keeps same-name media distinct through upload", async () => {
  const cards = parseMarkdown(
    "Q::![[A/p.png]] ![[B/p.png]]\nOther::![[Book#Missing]]",
  ).cards;
  const app = {
    metadataCache: {
      getFirstLinkpathDest: (path: string) => ({
        path,
        extension: path === "Book" ? "md" : "png",
      }),
    },
    vault: {
      cachedRead: async () => "# Private\nSecret",
      readBinary: async ({ path }: { path: string }) =>
        new TextEncoder().encode(path).buffer,
    },
  };
  const prepared = await expandNoteEmbeds(
    app as never,
    { path: "note.md" } as never,
    cards,
  );
  expect(prepared.cards).toHaveLength(1);
  expect(prepared.warnings[0]).toContain("Missing");
  const uploaded: string[] = [];
  const client = {
    storeMediaFile: async (name: string) => {
      uploaded.push(name);
      return name;
    },
  };
  await uploadMedia(
    app as never,
    client as never,
    prepared.assets,
    prepared.cards,
    prepared.warnings,
  );
  expect(new Set(uploaded).size).toBe(2);
  const html = markdownToAnki(prepared.cards[0]!.back);
  for (const name of uploaded) expect(html).toContain(name);
  expect(cards[0]!.back).toContain("A/p.png");
});
