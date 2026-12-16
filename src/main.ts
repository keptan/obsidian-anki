import { maintainModels } from "./model-maintenance";
import { Notice, Plugin, TFile } from "obsidian";
import { AnkiClient } from "./anki";
import { SyncCoordinator, type SyncOutcome } from "./coordinator";
import type { PluginState } from "./domain";
import { DEFAULT_SETTINGS, type Settings, SettingsTab } from "./settings";
import { createState, loadState } from "./state";

interface Data {
  settings: Settings;
  state: PluginState;
}
export default class AnkiForgePlugin extends Plugin {
  settings: Settings = DEFAULT_SETTINGS;
  private state: PluginState = createState();
  private coordinator!: SyncCoordinator;
  private saving = Promise.resolve();
  async onload() {
    const data = (await this.loadData()) as Partial<Data> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...data?.settings };
    this.state = loadState(data?.state);
    this.coordinator = new SyncCoordinator(
      this.app,
      this.settings,
      this.state,
      () => this.saveSettings(),
    );
    this.addCommand({
      id: "sync-current-note",
      name: "Sync current note to Anki",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) void this.coordinator.sync(file);
        return true;
      },
    });
    this.addRibbonIcon("layers", "Sync flashcards to Anki", () => {
      const file = this.app.workspace.getActiveFile();
      if (file) void this.coordinator.sync(file);
      else new Notice("Open a Markdown note first.");
    });
    this.addCommand({
      id: "sync-all-notes",
      name: "Sync all opted-in notes",
      callback: () =>
        void this.syncFiles(
          this.app.vault.getMarkdownFiles().filter((f) => this.hasAnkiDeck(f)),
        ),
    });
    this.addCommand({
      id: "sync-current-folder",
      name: "Sync opted-in notes in current folder",
      checkCallback: (checking) => {
        const folder = this.app.workspace.getActiveFile()?.parent?.path;
        if (folder === undefined) return false;
        if (!checking)
          void this.syncFiles(
            this.app.vault
              .getMarkdownFiles()
              .filter((f) => f.parent?.path === folder && this.hasAnkiDeck(f)),
          );
        return true;
      },
    });
    this.addCommand({
      id: "restore-forge-models",
      name: "Restore Forge templates and CSS",
      callback: () =>
        void maintainModels(
          this.app,
          new AnkiClient(this.settings.endpoint),
        ).catch(
          (error) =>
            new Notice(`Forge model maintenance failed: ${String(error)}`),
        ),
    });
    this.addSettingTab(new SettingsTab(this.app, this));
    const status = this.addStatusBarItem();
    const updateStatus = async () => {
      try {
        await new AnkiClient(this.settings.endpoint, 2_500).version();
        status.setText("Anki ⚡");
        status.setAttr("aria-label", "AnkiConnect is available");
      } catch {
        status.setText("Anki ○");
        status.setAttr("aria-label", "AnkiConnect is unavailable");
      }
    };
    this.app.workspace.onLayoutReady(() => {
      void updateStatus();
      this.registerInterval(
        window.setInterval(() => void updateStatus(), 15_000),
      );
      const current = this.app.workspace.getActiveFile();
      if (this.settings.pullOnOpen && current && this.hasAnkiDeck(current))
        void this.coordinator.pull(current);
    });
    let previous = this.app.workspace.getActiveFile();
    this.registerEvent(
      this.app.workspace.on("file-open", (current) => {
        const closed = previous;
        previous = current;
        if (
          this.settings.syncOnClose &&
          closed &&
          closed.path !== current?.path &&
          this.hasAnkiDeck(closed)
        ) {
          // Let Obsidian finish flushing the editor buffer before reading the file.
          const timeout = window.setTimeout(
            () => void this.coordinator.sync(closed, false, true),
            250,
          );
          this.register(() => window.clearTimeout(timeout));
        }
        if (this.settings.pullOnOpen && current && this.hasAnkiDeck(current))
          void this.coordinator.pull(current);
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (!(file instanceof TFile)) return;
        let changed = false;
        for (const stored of Object.values(this.state.cards))
          if (stored.filePath === oldPath) {
            stored.filePath = file.path;
            // The source URL is rendered into Anki, so force a reviewed update.
            stored.fingerprint = "";
            changed = true;
          }
        if (changed) void this.saveSettings();
      }),
    );
  }
  saveSettings(): Promise<void> {
    // Different files can finish concurrently. Keep checkpoint writes ordered.
    const save = this.saving.then(() =>
      this.saveData({
        settings: this.settings,
        state: this.state,
      } satisfies Data),
    );
    this.saving = save.catch(() => {});
    return save;
  }
  private hasAnkiDeck(file: TFile): boolean {
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return (
      typeof frontmatter?.["anki-deck"] === "string" &&
      frontmatter["anki-deck"].trim().length > 0
    );
  }
  private async syncFiles(files: TFile[]) {
    const counts: Record<SyncOutcome, number> = {
      completed: 0,
      unchanged: 0,
      partial: 0,
      cancelled: 0,
      failed: 0,
      busy: 0,
    };
    for (const file of files)
      counts[await this.coordinator.sync(file, false)]++;
    new Notice(
      "Anki Forge: " +
        (Object.entries(counts)
          .filter(([, count]) => count)
          .map(([status, count]) => `${count} ${status}`)
          .join(", ") || "No opted-in notes."),
    );
  }
}
