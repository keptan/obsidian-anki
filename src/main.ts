import { recoverTransfers } from "./transfer";
import { validateEdit } from "./validation";
import { verifyTargets } from "./identity";
import { Notice, Plugin, TFile } from "obsidian";
import { AnkiClient } from "./anki";
import type { PluginState } from "./domain";
import {
  assertValidDocument,
  applyRemoteCards,
  findForgeMarkers,
  insertMarkers,
  type ParserOptions,
  parseMarkdown,
  removeForgeMarkers,
  separateInlineForgeMarkers,
} from "./parser";
import { DEFAULT_SETTINGS, type Settings, SettingsTab } from "./settings";
import { planSync, SyncEngine } from "./sync";
import { expandNoteEmbeds, uploadMedia } from "./media";
import { pullFromAnki } from "./pull";
import { ReportModal } from "./report-modal";
import { approveSync } from "./sync-preview-modal";
import { snapshot } from "./render";
import { commitPullResult, commitSyncResult, createState, loadState } from "./state";
import { discoverLegacy, legacyDeckFromSource, removeLegacyIds } from "./legacy";
import { chooseLegacy, chooseLegacyText } from "./legacy-modal";

interface Data {
  settings: Settings;
  state: PluginState;
}
export default class AnkiForgePlugin extends Plugin {
  settings: Settings = DEFAULT_SETTINGS;
  private state: PluginState = createState();
  private running = new Set<string>();
  async onload() {
    const data = (await this.loadData()) as Partial<Data> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...data?.settings };
    this.state = loadState(data?.state);
    this.addCommand({
      id: "sync-current-note",
      name: "Sync current note to Anki",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) void this.sync(file);
        return true;
      },
    });
    this.addRibbonIcon("layers", "Sync flashcards to Anki", () => {
      const file = this.app.workspace.getActiveFile();
      if (file) void this.sync(file);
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
        void this.pull(current);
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
            () => void this.sync(closed, false, true),
            250,
          );
          this.register(() => window.clearTimeout(timeout));
        }
        if (this.settings.pullOnOpen && current && this.hasAnkiDeck(current))
          void this.pull(current);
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
  async saveSettings() {
    await this.saveData({
      settings: this.settings,
      state: this.state,
    } satisfies Data);
  }
  private parserOptions(): ParserOptions {
    return {
      cardTag: this.settings.cardTag,
      context: this.settings.context,
      inlineSeparator: this.settings.inlineSeparator,
      reverseSeparator: this.settings.reverseSeparator,
    };
  }
  private managedTags(): string[] {
    return this.settings.defaultTag ? [this.settings.defaultTag] : [];
  }
  private async pullChanges(client: AnkiClient, file: TFile) {
    const result = await pullFromAnki(
      this.app,
      client,
      file,
      this.state,
      this.parserOptions(),
      this.managedTags(),
    );
    commitPullResult(this.state, result);
    return result;
  }
  private hasAnkiDeck(file: TFile): boolean {
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return (
      typeof frontmatter?.["anki-deck"] === "string" &&
      frontmatter["anki-deck"].trim().length > 0
    );
  }
  private async sync(
    file: TFile,
    announceRunning = true,
    silentWhenUnchanged = false,
  ) {
    if (this.running.has(file.path)) {
      if (announceRunning) new Notice("That note is already syncing.");
      return;
    }
    this.running.add(file.path);
    let provisionalKeys: string[] = [];
    try {
      const client = new AnkiClient(this.settings.endpoint);
      if ((await client.version()) < 6)
        throw new Error("AnkiConnect API 6 or newer is required");
      let source = await this.app.vault.read(file);
      const repaired = separateInlineForgeMarkers(source);
      if (repaired !== source) {
        await this.app.vault.process(file, (current) => {
          if (current !== source)
            throw new Error("The note changed during sync. Retry the sync.");
          return repaired;
        });
        source = repaired;
      }
      let parsed = parseMarkdown(source, this.parserOptions());
      assertValidDocument(parsed);
      const recovery = await recoverTransfers(client, this.state, parsed.cards);
      if (recovery.pending.length) {
        if (recovery.retry.length) {
          const restored = removeForgeMarkers(source, recovery.retry);
          await this.app.vault.process(file, current => {
            if (current !== source) throw new Error("The note changed during recovery.");
            return restored;
          });
          source = restored;
          parsed = parseMarkdown(source, this.parserOptions());
          assertValidDocument(parsed);
        }
        this.state.pendingTransfers = this.state.pendingTransfers?.filter(p => !recovery.pending.includes(p));
        await this.saveSettings();
      }
      const reconcileWarnings = await this.reconcileKeys(
        client,
        parsed.cards,
        file.path,
      );
      // Reconciliation must precede pulling. This lets a copied/imported note
      // adopt its existing Anki notes before either side is changed.
      const pull = await this.pullChanges(client, file);
      if (pull.cancelled) return;
      if (pull.changed || pull.detached) await this.saveSettings();
      source = await this.app.vault.read(file);
      parsed = parseMarkdown(source, this.parserOptions());
      assertValidDocument(parsed);
      const original = source;
      const legacy = this.settings.transferLegacyCards ? await discoverLegacy(
        client,
        parsed.cards,
        legacyDeckFromSource(source) ?? parsed.deck ?? this.settings.deck,
        {
          vault: this.app.vault.getName(),
          path: file.path,
          allowBasename: this.app.vault.getMarkdownFiles()
            .filter((candidate) => candidate.name === file.name).length === 1,
        },
      ) : [];
      const legacyChoice = await chooseLegacy(this.app, file.path, legacy);
      if (legacyChoice === "cancel") return;
      const adoptions = legacyChoice === "transfer" ? legacy : [];
      if (adoptions.length) {
        const edits: { card: (typeof parsed.cards)[number]; value: (typeof adoptions)[number]["remote"] }[] = [];
        for (const match of adoptions.filter((item) => item.changed)) {
          const card = parsed.cards[match.index]!;
          const choice = await chooseLegacyText(this.app, card.range.line, snapshot(card), match.remote);
          if (choice === "cancel") return;
          if (choice === "remote") edits.push({ card, value: match.remote });
        }
        if (edits.length) {
          const updated = applyRemoteCards(source, edits, [], parsed.globalTags, this.parserOptions());
          const checked = parseMarkdown(updated, this.parserOptions());
          validateEdit(parsed, checked, edits);
          source = updated;
          parsed = checked;
        }
      }
      const existingKeys = new Set(
        parsed.cards.map((card) => card.key).filter(Boolean),
      );
      const marked = insertMarkers(source, parsed.cards, () =>
        this.shortKey(existingKeys),
      );
      if (marked.source !== source) {
        const checked = parseMarkdown(marked.source, this.parserOptions());
        validateEdit(parsed, checked, [], [], marked.keys);
        source = marked.source;
        parsed = checked;
      }
      const sourceSnapshots = new Map(
        parsed.cards.flatMap((card) =>
          card.key ? [[card.key, snapshot(card)] as const] : [],
        ),
      );
      const prepared = await expandNoteEmbeds(
        this.app,
        file,
        parsed.cards,
      );
      const mediaWarnings = prepared.warnings;
      const parentPath = file.parent?.path;
      const deck =
        parsed.deck ??
        (this.settings.transferLegacyCards ? legacyDeckFromSource(source) : undefined) ??
        (this.settings.folderDecks && parentPath && parentPath !== "/"
          ? parentPath.replaceAll("/", "::")
          : this.settings.deck);
      const plan = planSync(
        prepared.cards,
        this.state,
        pull.reviewed,
        file.path,
        deck,
        findForgeMarkers(source),
        new Map(adoptions.flatMap((match) => {
          const key = parsed.cards[match.index]?.key;
          return key ? [[key, match.note] as const] : [];
        })),
      );
      if (!(await approveSync(this.app, file.path, plan))) {
        new Notice(
          "Anki Forge sync cancelled. No planned Anki changes were applied.",
        );
        await this.saveSettings();
        return;
      }
      if ((await this.app.vault.read(file)) !== original)
        throw new Error("The note changed during sync. Retry the sync.");
      await verifyTargets(client, this.state, plan, file.path);
      if (source !== original) {
        await this.app.vault.process(file, current => {
          if (current !== original) throw new Error("The note changed during review. Retry the sync.");
          return source;
        });
        provisionalKeys = marked.keys;
      }
      mediaWarnings.push(
        ...(await uploadMedia(this.app, client, file, prepared.cards)),
      );
      if ((await this.app.vault.read(file)) !== source)
        throw new Error("The note changed during sync. Retry the sync.");
      const result = await new SyncEngine(client).apply(
        plan,
        deck,
        `obsidian://open?vault=${encodeURIComponent(this.app.vault.getName())}&file=${encodeURIComponent(file.path)}`,
        this.managedTags(),
        async item => {
          (this.state.pendingTransfers ??= []).push(item);
          await this.saveSettings();
        },
      );
      provisionalKeys = provisionalKeys.filter(key => !result.summary.uncertainKeys.includes(key));
      this.state.pendingTransfers = this.state.pendingTransfers?.filter(p => !result.migratedIds.includes(p.noteId));
      commitSyncResult(this.state, result, deck, file.path, sourceSnapshots);
      if (adoptions.length) await this.saveSettings();
      const adoptedLegacyIds = adoptions
        .filter((match) => result.migratedIds.includes(match.note.noteId))
        .flatMap((match) => match.matchedBy === "id" && match.note.noteId ? [match.note.noteId] : []);
      if (adoptedLegacyIds.length) {
        const cleaned = removeLegacyIds(source, adoptedLegacyIds, adoptions
          .filter(match => adoptedLegacyIds.includes(match.note.noteId))
          .map(match => parsed.cards[match.index]!));
        validateEdit(parsed, parseMarkdown(cleaned, this.parserOptions()));
        if (cleaned !== source)
          await this.app.vault.process(file, (current) => {
            if (current !== source)
              throw new Error("The note changed while removing old card IDs. Retry the sync.");
            return cleaned;
          });
      }
      const summary = result.summary;
      const failedKeys = provisionalKeys.filter(
        (key) => !this.state.cards[key] && !summary.uncertainKeys.includes(key),
      );
      await this.removeUncommittedMarkers(file, failedKeys);
      provisionalKeys = [];
      summary.failures.push(...reconcileWarnings, ...mediaWarnings);
      await this.saveSettings();
      const changed = summary.created + summary.migrated + summary.updated + summary.deleted > 0;
      if (!silentWhenUnchanged || changed || summary.failures.length)
        new Notice(
          `Anki Forge: ${summary.created} created, ${summary.migrated} transferred, ${summary.updated} updated, ${summary.deleted} deleted, ${summary.unchanged} unchanged.`,
        );
      if (summary.failures.length) new ReportModal(this.app, summary).open();
    } catch (error) {
      await this.removeUncommittedMarkers(
        file,
        provisionalKeys.filter((key) => !this.state.cards[key]),
      );
      console.error("Anki Forge sync failed", error);
      new Notice(
        `Anki Forge failed: ${error instanceof Error ? error.message : String(error)}`,
        10_000,
      );
    } finally {
      this.running.delete(file.path);
    }
  }
  private async reconcileKeys(
    client: AnkiClient,
    cards: ReturnType<typeof parseMarkdown>["cards"],
    filePath: string,
  ): Promise<string[]> {
    const warnings: string[] = [];
    for (const card of cards)
      if (card.key) {
        const ids = await client.findNotes(`ForgeKey:${card.key}`);
        if (ids.length > 1) throw new Error(`Multiple Anki notes share Forge key ${card.key}. Resolve the duplicate first.`);
        const stored = this.state.cards[card.key];
        if (
          stored?.filePath &&
          stored.filePath !== filePath &&
          (await this.fileStillOwnsKey(stored.filePath, card.key))
        )
          throw new Error(
            `Forge key ${card.key} also exists in ${stored.filePath}. Remove or replace one block ID before syncing.`,
          );
        if (!stored && ids.length) {
          const baseline = snapshot(card);
          this.state.cards[card.key] = {
            noteId: ids[0]!,
            fingerprint: "",
            source: baseline,
            remote: baseline,
            filePath,
          };
        } else if (stored && ids.length && !ids.includes(stored.noteId))
          this.state.cards[card.key] = {
            ...stored,
            noteId: ids[0]!,
            fingerprint: "",
            filePath,
          };
        else if (stored && stored.filePath !== filePath) {
          stored.filePath = filePath;
          stored.fingerprint = "";
        }
      }
    return warnings;
  }
  private async fileStillOwnsKey(path: string, key: string): Promise<boolean> {
    const candidate = this.app.vault.getAbstractFileByPath(path);
    if (!(candidate instanceof TFile)) return false;
    const parsed = parseMarkdown(
      await this.app.vault.cachedRead(candidate),
      this.parserOptions(),
    );
    return parsed.cards.some((card) => card.key === key);
  }
  private async removeUncommittedMarkers(file: TFile, keys: string[]) {
    if (!keys.length) return;
    await this.app.vault.process(file, (source) =>
      removeForgeMarkers(source, keys),
    );
  }
  private async pull(file: TFile) {
    if (this.running.has(file.path)) return;
    this.running.add(file.path);
    try {
      const summary = await this.pullChanges(
        new AnkiClient(this.settings.endpoint),
        file,
      );
      if (summary.changed || summary.detached) {
        await this.saveSettings();
        new Notice(
          `Anki Forge: pulled ${summary.changed} edit(s), detached ${summary.detached} deleted card(s).`,
        );
      }
    } catch (error) {
      console.warn("Anki Forge pull skipped", error);
      new Notice(
        `Anki Forge pull skipped: ${error instanceof Error ? error.message : String(error)}`,
        10_000,
      );
    } finally {
      this.running.delete(file.path);
    }
  }
  private shortKey(existing: Set<string | undefined>): string {
    let key: string;
    do {
      const values = crypto.getRandomValues(new Uint32Array(2));
      key = `${values[0]!.toString(36)}${values[1]!.toString(36)}`.slice(0, 10);
    } while (existing.has(key));
    existing.add(key);
    return key;
  }
  private async syncFiles(files: TFile[]) {
    let done = 0;
    for (const file of files) {
      await this.sync(file, false);
      done++;
    }
    new Notice(`Anki Forge finished ${done} note(s).`);
  }
}
