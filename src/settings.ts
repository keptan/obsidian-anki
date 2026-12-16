import {
  App,
  PluginSettingTab,
  Setting,
  type SettingDefinitionItem,
} from "obsidian";
import type AnkiForgePlugin from "./main";
export interface Settings {
  endpoint: string;
  deck: string;
  folderDecks: boolean;
  cardTag: string;
  context: boolean;
  defaultTag: string;
  inlineSeparator: string;
  reverseSeparator: string;
  syncOnClose: boolean;
  pullOnOpen: boolean;
  transferLegacyCards: boolean;
}
export const DEFAULT_SETTINGS: Settings = {
  endpoint: "http://127.0.0.1:8765",
  deck: "Default",
  folderDecks: true,
  cardTag: "card",
  context: true,
  defaultTag: "obsidian",
  inlineSeparator: "::",
  reverseSeparator: ":::",
  syncOnClose: true,
  pullOnOpen: true,
  transferLegacyCards: false,
};

type TextSetting =
  | "endpoint"
  | "deck"
  | "cardTag"
  | "inlineSeparator"
  | "reverseSeparator"
  | "defaultTag";
type ToggleSetting =
  | "folderDecks"
  | "context"
  | "syncOnClose"
  | "pullOnOpen"
  | "transferLegacyCards";

const controls = [
  { name: "AnkiConnect endpoint", type: "text", key: "endpoint" },
  { name: "Default deck", type: "text", key: "deck" },
  { name: "Use folder decks", type: "toggle", key: "folderDecks" },
  { name: "Include heading context", type: "toggle", key: "context" },
  { name: "Card tag", type: "text", key: "cardTag" },
  { name: "Inline separator", type: "text", key: "inlineSeparator" },
  { name: "Reversed separator", type: "text", key: "reverseSeparator" },
  { name: "Default Anki tag", type: "text", key: "defaultTag" },
  {
    name: "Automatically sync when leaving a note",
    type: "toggle",
    key: "syncOnClose",
    desc: "Syncs opted-in notes after you switch away from them.",
  },
  {
    name: "Automatically pull when opening a note",
    type: "toggle",
    key: "pullOnOpen",
    desc: "Checks opted-in notes for changes made in Anki.",
  },
  {
    name: "Offer to transfer older Anki cards",
    type: "toggle",
    key: "transferLegacyCards",
    desc: "Finds cards from the older Obsidian workflow and offers to keep their review history. Off by default; normal sync can create separate Forge cards.",
  },
] as const;

const normalizeText = (
  key: TextSetting,
  value: string,
  previous: string,
): string => {
  switch (key) {
    case "endpoint":
    case "defaultTag":
      return value.trim();
    case "deck":
      return value.trim() || "Default";
    case "cardTag":
      return value.trim() || "card";
    case "inlineSeparator":
    case "reverseSeparator":
      return value || previous;
  }
};

export class SettingsTab extends PluginSettingTab {
  constructor(
    app: App,
    private plugin: AnkiForgePlugin,
  ) {
    super(app, plugin);
  }
  getSettingDefinitions(): SettingDefinitionItem[] {
    return controls.map((row) => ({
      name: row.name,
      ...("desc" in row ? { desc: row.desc } : {}),
      control: { type: row.type, key: row.key },
    }));
  }
  getControlValue(key: string): unknown {
    return this.plugin.settings[key as keyof Settings];
  }
  async setControlValue(key: string, value: unknown): Promise<void> {
    if (typeof value === "string") {
      const textKey = key as TextSetting;
      this.plugin.settings[textKey] = normalizeText(
        textKey,
        value,
        this.plugin.settings[textKey],
      );
    } else if (typeof value === "boolean") {
      this.plugin.settings[key as ToggleSetting] = value;
    } else {
      return;
    }
    await this.plugin.saveSettings();
  }
  display() {
    this.containerEl.empty();
    for (const row of controls)
      if (row.type === "text") this.addText(row.name, row.key);
      else this.addToggle(row.name, row.key, "desc" in row ? row.desc : undefined);
  }
  private addText(
    name: string,
    key: TextSetting,
  ) {
    new Setting(this.containerEl).setName(name).addText((text) =>
      text.setValue(this.plugin.settings[key]).onChange(async (value) => {
        this.plugin.settings[key] = normalizeText(
          key,
          value,
          this.plugin.settings[key],
        );
        await this.plugin.saveSettings();
      }),
    );
  }
  private addToggle(
    name: string,
    key: ToggleSetting,
    desc?: string,
  ) {
    const setting = new Setting(this.containerEl).setName(name);
    if (desc) setting.setDesc(desc);
    setting.addToggle((toggle) =>
      toggle.setValue(this.plugin.settings[key]).onChange(async (value) => {
        this.plugin.settings[key] = value;
        await this.plugin.saveSettings();
      }),
    );
  }
}
