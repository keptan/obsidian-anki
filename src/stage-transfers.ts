import type { App, TFile } from "obsidian";
import type { AnkiClient } from "./anki";
import type { ParsedDocument } from "./domain";
import { discoverLegacy, legacyDeckFromSource } from "./legacy";
import { chooseLegacy, chooseLegacyText } from "./legacy-modal";
import { applyRemoteCards, parseMarkdown } from "./parser";
import { snapshot } from "./render";
import type { Settings } from "./settings";
import { validateEdit } from "./validation";

export async function stageTransfers(
  app: App,
  client: AnkiClient,
  file: TFile,
  settings: Settings,
  source: string,
  parsed: ParsedDocument,
) {
  const legacy = settings.transferLegacyCards
    ? await discoverLegacy(
        client,
        parsed.cards,
        legacyDeckFromSource(source) ?? parsed.deck ?? settings.deck,
        {
          vault: app.vault.getName(),
          path: file.path,
          allowBasename:
            app.vault
              .getMarkdownFiles()
              .filter((candidate) => candidate.name === file.name).length === 1,
        },
      )
    : [];
  const legacyChoice = await chooseLegacy(app, file.path, legacy);
  if (legacyChoice === "cancel") return;
  const adoptions = legacyChoice === "transfer" ? legacy : [];
  if (adoptions.length) {
    const edits: {
      card: (typeof parsed.cards)[number];
      value: (typeof adoptions)[number]["remote"];
    }[] = [];
    for (const match of adoptions.filter((item) => item.changed)) {
      const card = parsed.cards[match.index]!;
      const choice = await chooseLegacyText(
        app,
        card.range.line,
        snapshot(card),
        match.remote,
      );
      if (choice === "cancel") return;
      if (choice === "remote") edits.push({ card, value: match.remote });
    }
    if (edits.length) {
      const updated = applyRemoteCards(
        source,
        edits,
        [],
        parsed.globalTags,
        settings,
      );
      const checked = parseMarkdown(updated, settings);
      validateEdit(parsed, checked, edits);
      source = updated;
      parsed = checked;
    }
  }
  return { source, parsed, adoptions };
}
