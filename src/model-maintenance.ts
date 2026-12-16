import { type App, Modal, Notice, Setting } from "obsidian";
import type { AnkiClient } from "./anki";
import { modelDefinitions, MODEL_VERSION } from "./models";

/** Explicit, user-approved reset. Routine sync never rewrites existing styles. */
export async function maintainModels(app: App, client: AnkiClient) {
  const existing = new Set(await client.modelNames());
  const { definitions, css } = modelDefinitions();
  const targets = definitions.filter((d) => existing.has(d.modelName));
  if (!targets.length) {
    new Notice("No Forge note types exist in the active Anki profile.");
    return;
  }
  const approved = await new Promise<boolean>((resolve) => {
    new (class extends Modal {
      onOpen() {
        this.titleEl.setText(
          `Restore Forge templates and CSS (v${MODEL_VERSION})?`,
        );
        this.contentEl.createEl("p", {
          text: "This replaces custom templates and CSS on these note types across all decks and adds missing required fields. Extra fields and field order are preserved.",
        });
        const list = this.contentEl.createEl("ul");
        for (const target of targets)
          list.createEl("li", { text: target.modelName });
        new Setting(this.contentEl)
          .addButton((b) =>
            b.setButtonText("Cancel").onClick(() => this.close()),
          )
          .addButton((b) =>
            b
              .setWarning()
              .setButtonText("Restore defaults")
              .onClick(() => {
                resolve(true);
                this.close();
              }),
          );
      }
      onClose() {
        resolve(false);
        this.contentEl.empty();
      }
    })(app).open();
  });
  if (!approved) return;
  for (const target of targets) {
    const fields = await client.modelFieldNames(target.modelName);
    for (const field of target.inOrderFields)
      if (!fields.includes(field))
        await client.modelFieldAdd(target.modelName, field);
    await client.updateModelTemplates(
      target.modelName,
      Object.fromEntries(
        target.cardTemplates.map(({ Name, Front, Back }) => [
          Name,
          { Front, Back },
        ]),
      ),
    );
    await client.updateModelStyling(target.modelName, css);
  }
  new Notice(`Restored ${targets.length} Forge note types.`);
}
