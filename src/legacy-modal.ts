import { type App, Modal, Setting } from "obsidian";
import type { LegacyMatch } from "./legacy";
import type { CardSnapshot } from "./domain";

export type LegacyChoice = "transfer" | "ignore" | "cancel";

export function chooseLegacy(app: App, filePath: string, matches: LegacyMatch[]): Promise<LegacyChoice> {
  if (!matches.length) return Promise.resolve("ignore");
  return new Promise((resolve) => new (class extends Modal {
    private settled = false;
    onOpen() {
      this.titleEl.setText("Existing Anki cards found");
      this.contentEl.createEl("p", { text: filePath });
      this.contentEl.createEl("p", { text: `${matches.length} older Anki note(s) match cards in this file. Transferring changes their note type to Anki Forge and keeps their existing Anki note and card IDs when Anki permits it.` });
      this.contentEl.createEl("p", { text: "Ignoring leaves the old cards in Anki and creates new Forge cards during sync." });
      this.contentEl.createEl("p", { text: "Cards without a safe match appear as new cards in the sync preview. Review that list before approving." });
      const details = this.contentEl.createEl("details");
      details.createEl("summary", { text: "Review matches" });
      const list = details.createEl("ul");
      for (const match of matches)
        list.createEl("li", { text: `Anki note ${match.note.noteId} (${match.matchedBy}), ${match.changed ? "text differs" : "text matches"}` });
      new Setting(this.contentEl)
        .addButton((b) => b.setButtonText("Cancel sync").onClick(() => this.choose("cancel")))
        .addButton((b) => b.setButtonText("Ignore old cards").onClick(() => this.choose("ignore")))
        .addButton((b) => b.setCta().setButtonText("Transfer cards").onClick(() => this.choose("transfer")));
    }
    private choose(value: LegacyChoice) {
      if (this.settled) return;
      this.settled = true;
      resolve(value);
      this.close();
    }
    onClose() {
      if (!this.settled) resolve("cancel");
      this.contentEl.empty();
    }
  })(app).open());
}

export function chooseLegacyText(
  app: App, line: number, local: CardSnapshot, remote: CardSnapshot,
): Promise<"local" | "remote" | "cancel"> {
  return new Promise((resolve) => new (class extends Modal {
    private settled = false;
    onOpen() {
      this.titleEl.setText(`Older Anki card differs on line ${line}`);
      this.contentEl.createEl("p", { text: "Choose which text to use when transferring this card." });
      this.contentEl.createEl("h4", { text: "Obsidian" });
      this.contentEl.createEl("pre", { text: `${local.front}\n${local.back}` });
      this.contentEl.createEl("h4", { text: "Anki" });
      this.contentEl.createEl("pre", { text: `${remote.front}\n${remote.back}` });
      new Setting(this.contentEl)
        .addButton((b) => b.setButtonText("Cancel sync").onClick(() => this.choose("cancel")))
        .addButton((b) => b.setButtonText("Keep Obsidian").onClick(() => this.choose("local")))
        .addButton((b) => b.setCta().setButtonText("Use Anki").onClick(() => this.choose("remote")));
    }
    private choose(value: "local" | "remote" | "cancel") {
      if (this.settled) return;
      this.settled = true;
      resolve(value);
      this.close();
    }
    onClose() {
      if (!this.settled) resolve("cancel");
      this.contentEl.empty();
    }
  })(app).open());
}
