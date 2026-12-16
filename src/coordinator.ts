import { changedCards, planSync } from "./planner";
import { recoverTransfers } from "./transfer";
import { validateEdit } from "./validation";
import { verifyTargets } from "./identity";
import { type App, Notice, TFile } from "obsidian";
import { AnkiClient, type AnkiNote } from "./anki";
import type { PluginState, PendingTransfer, CardSnapshot } from "./domain";
import {
  assertValidDocument,
  findForgeMarkers,
  insertMarkers,
  type ParserOptions,
  parseMarkdown,
  removeForgeMarkers,
  separateInlineForgeMarkers,
} from "./parser";
import type { Settings } from "./settings";
import { SyncEngine } from "./sync";
import { expandNoteEmbeds, uploadMedia } from "./media";
import { pullFromAnki, type PullSummary } from "./pull";
import { ReportModal } from "./report-modal";
import { approveSync } from "./sync-preview-modal";
import { snapshot } from "./render";
import { commitPullResult, commitSyncResult } from "./state";
import { legacyDeckFromSource, removeLegacyIds } from "./legacy";
import { stageTransfers } from "./stage-transfers";
import { reconcileKeys } from "./reconcile";

export type SyncOutcome =
  | "completed"
  | "unchanged"
  | "cancelled"
  | "partial"
  | "failed"
  | "busy";

export class SyncCoordinator {
  private running = new Set<TFile>();
  constructor(
    private app: App,
    private settings: Settings,
    private state: PluginState,
    private saveSettings: () => Promise<void>,
    private connect = () => new AnkiClient(this.settings.endpoint),
  ) {}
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
  private async pullChanges(
    client: AnkiClient,
    file: TFile,
    reconciled?: { source: string; notes: AnkiNote[] },
  ) {
    const result = await pullFromAnki(
      this.app,
      client,
      file,
      this.state,
      this.parserOptions(),
      this.managedTags(),
      reconciled,
    );
    commitPullResult(this.state, result);
    return result;
  }
  async sync(
    file: TFile,
    announceRunning = true,
    silentWhenUnchanged = false,
  ): Promise<SyncOutcome> {
    const path = file.path;
    if (this.running.has(file)) {
      if (announceRunning) new Notice("That note is already syncing.");
      return "busy";
    }
    this.running.add(file);
    let provisionalKeys: string[] = [];
    let written: string | undefined;
    try {
      const client = this.connect();
      if ((await client.version()) < 6)
        throw new Error("AnkiConnect API 6 or newer is required");
      const { source, parsed } = await this.readAndRecover(client, file);
      const notes = await reconcileKeys(
        this.app,
        this.state,
        client,
        parsed.cards,
        file.path,
      );
      // Reconciliation must precede pulling. This lets a copied/imported note
      // adopt its existing Anki notes before either side is changed.
      const pull = await this.pullChanges(client, file, { source, notes });
      if (pull.cancelled) return "cancelled";
      if (pull.changed || pull.detached) await this.saveSettings();
      const draft = await this.prepare(client, file, pull);
      if (!draft) return "cancelled";
      const { plan, deck, prepared, sourceSnapshots, marked } = draft;
      const mediaWarnings = prepared.warnings;
      if (!changedCards(plan).length && !plan.remove.length) {
        await this.saveSettings();
        if (mediaWarnings.length) {
          new ReportModal(this.app, {
            created: 0,
            migrated: 0,
            updated: 0,
            deleted: 0,
            failures: mediaWarnings,
            unchanged: plan.unchanged,
            uncertainKeys: [],
          }).open();
          return "partial";
        }
        if (!silentWhenUnchanged)
          new Notice(`Anki Forge: ${plan.unchanged} unchanged.`);
        return pull.changed || pull.detached ? "completed" : "unchanged";
      }
      if (!(await approveSync(this.app, file.path, plan))) {
        new Notice(
          "Anki Forge sync cancelled. No planned Anki changes were applied.",
        );
        await this.saveSettings();
        return "cancelled";
      }
      if (
        path !== file.path ||
        (await this.app.vault.read(file)) !== pull.source
      )
        throw new Error("The note changed during sync. Retry the sync.");
      await verifyTargets(client, this.state, plan, file.path);
      if (draft.source !== pull.source) {
        await this.app.vault.process(file, (current) => {
          if (current !== pull.source)
            throw new Error("The note changed during review. Retry the sync.");
          return draft.source;
        });
        written = draft.source;
        provisionalKeys = marked.keys;
      }
      const failedMedia = await uploadMedia(
        this.app,
        client,
        prepared.assets,
        changedCards(plan),
        mediaWarnings,
      );
      const executable = {
        ...plan,
        create: plan.create.filter((card) => !failedMedia.has(card)),
        update: plan.update.filter((item) => !failedMedia.has(item.card)),
        migrate: plan.migrate.filter((item) => !failedMedia.has(item.card)),
      };
      if (
        path !== file.path ||
        (await this.app.vault.read(file)) !== draft.source
      )
        throw new Error("The note changed during sync. Retry the sync.");
      const result = await new SyncEngine(client).apply(
        executable,
        deck,
        `obsidian://open?vault=${encodeURIComponent(this.app.vault.getName())}&file=${encodeURIComponent(file.path)}`,
        this.managedTags(),
        (item) =>
          this.checkpoint(item, file.path, sourceSnapshots.get(item.key)),
      );
      provisionalKeys = provisionalKeys.filter(
        (key) => !result.summary.uncertainKeys.includes(key),
      );
      commitSyncResult(this.state, result, deck, file.path, sourceSnapshots);
      const summary = result.summary;
      const failedKeys = provisionalKeys.filter(
        (key) => !this.state.cards[key],
      );
      if (path !== file.path)
        for (const { card } of result.succeeded)
          if (card.key) this.state.cards[card.key]!.fingerprint = "";
      await this.saveSettings();
      await this.finishMarkdown(file, draft, result.migratedIds, failedKeys);
      provisionalKeys = [];
      summary.failures.push(...mediaWarnings);
      const changed =
        summary.created + summary.migrated + summary.updated + summary.deleted >
        0;
      if (!silentWhenUnchanged || changed || summary.failures.length)
        new Notice(
          `Anki Forge: ${summary.created} created, ${summary.migrated} transferred, ${summary.updated} updated, ${summary.deleted} deleted, ${summary.unchanged} unchanged.`,
        );
      if (summary.failures.length) {
        new ReportModal(this.app, summary).open();
        return "partial";
      }
      return changed || pull.changed || pull.detached
        ? "completed"
        : "unchanged";
    } catch (error) {
      if (written)
        await this.removeUncommittedMarkers(
          file,
          written,
          provisionalKeys.filter(
            (key) =>
              !this.state.cards[key] &&
              !this.state.pendingTransfers?.some((item) => item.key === key),
          ),
        ).catch((cleanup) =>
          console.error("Forge marker cleanup failed", cleanup),
        );
      console.error("Anki Forge sync failed", error);
      new Notice(
        `Anki Forge failed: ${error instanceof Error ? error.message : String(error)}`,
        10_000,
      );
      return "failed";
    } finally {
      this.running.delete(file);
    }
  }
  private async readAndRecover(client: AnkiClient, file: TFile) {
    let source = await this.app.vault.read(file);
    let parsed = parseMarkdown(source, this.parserOptions());
    assertValidDocument(parsed);
    const repaired = separateInlineForgeMarkers(source, parsed.cards);
    if (repaired !== source) {
      parsed = parseMarkdown(repaired, this.parserOptions());
      assertValidDocument(parsed);
      await this.app.vault.process(file, (current) => {
        if (current !== source)
          throw new Error("The note changed during sync. Retry the sync.");
        return repaired;
      });
      source = repaired;
    }
    const recovery = await recoverTransfers(client, this.state, parsed.cards);
    if (recovery.pending.length) {
      const converted = recovery.pending.filter(
        (item) => !recovery.retry.includes(item.key),
      );
      const verifiedKeys = new Set(converted.map((item) => item.key));
      const cleaned = removeLegacyIds(
        source,
        converted.map((item) => item.noteId),
        parsed.cards.filter((card) => card.key && verifiedKeys.has(card.key)),
      );
      const restored = removeForgeMarkers(cleaned, recovery.retry);
      if (restored !== source) {
        const checked = parseMarkdown(restored, this.parserOptions());
        const expected = parsed.cards.map((card) =>
          card.key && recovery.retry.includes(card.key)
            ? { ...card, key: undefined }
            : card,
        );
        validateEdit({ ...parsed, cards: expected }, checked);
        await this.app.vault.process(file, (current) => {
          if (current !== source)
            throw new Error("The note changed during recovery.");
          return restored;
        });
        source = restored;
        parsed = checked;
      }
      for (const item of converted) {
        if (item.baseline && !this.state.cards[item.key])
          this.state.cards[item.key] = item.baseline;
      }
      this.state.pendingTransfers = this.state.pendingTransfers?.filter(
        (p) => !recovery.pending.includes(p),
      );
      await this.saveSettings();
    }
    return { source, parsed };
  }

  private async prepare(client: AnkiClient, file: TFile, pull: PullSummary) {
    let source = pull.source;
    let parsed = parseMarkdown(source, this.parserOptions());
    assertValidDocument(parsed);

    const staged = await stageTransfers(
      this.app,
      client,
      file,
      this.settings,
      source,
      parsed,
    );
    if (!staged) return;
    ({ source, parsed } = staged);
    const { adoptions } = staged;
    const existingKeys = new Set([
      ...Object.keys(this.state.cards),
      ...findForgeMarkers(source),
    ]);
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
    const prepared = await expandNoteEmbeds(this.app, file, parsed.cards);

    const parentPath = file.parent?.path;
    const deck =
      parsed.deck ??
      (this.settings.transferLegacyCards
        ? legacyDeckFromSource(source)
        : undefined) ??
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
      new Map(
        adoptions.flatMap((match) => {
          const key = parsed.cards[match.index]?.key;
          return key ? [[key, match.note] as const] : [];
        }),
      ),
    );
    return {
      plan,
      deck,
      prepared,
      sourceSnapshots,
      marked,
      source,
      parsed,
      adoptions,
      original: pull.source,
    };
  }

  private async checkpoint(
    item: PendingTransfer,
    path: string,
    source?: CardSnapshot,
  ) {
    if (item.baseline) {
      item.baseline.source = source;
      item.baseline.filePath = path;
    }
    (this.state.pendingTransfers ??= []).push(item);
    try {
      await this.saveSettings();
    } catch (error) {
      this.state.pendingTransfers = this.state.pendingTransfers.filter(
        (p) => p !== item,
      );
      throw error;
    }
  }

  private async finishMarkdown(
    file: TFile,
    draft: NonNullable<Awaited<ReturnType<SyncCoordinator["prepare"]>>>,
    migratedIds: number[],
    failedKeys: string[],
  ) {
    const { source, parsed, adoptions } = draft;
    const converted = adoptions.filter(
      (m) => m.matchedBy === "id" && migratedIds.includes(m.note.noteId),
    );
    const cleaned = removeLegacyIds(
      source,
      converted.map((m) => m.note.noteId),
      converted.map((m) => parsed.cards[m.index]!),
    );
    let final = failedKeys.length
      ? removeForgeMarkers(cleaned, failedKeys)
      : cleaned;
    if (failedKeys.length && failedKeys.length === draft.marked.keys.length)
      final = draft.original;
    if (final !== source) {
      if (final !== draft.original) {
        const expected = parsed.cards.map((card) =>
          card.key && failedKeys.includes(card.key)
            ? { ...card, key: undefined }
            : card,
        );
        validateEdit(
          { ...parsed, cards: expected },
          parseMarkdown(final, this.parserOptions()),
        );
      }
      await this.app.vault.process(file, (current) => {
        if (current !== source)
          throw new Error("The note changed during cleanup. Retry the sync.");
        return final;
      });
    }
    if (migratedIds.length) {
      this.state.pendingTransfers = this.state.pendingTransfers?.filter(
        (p) => !migratedIds.includes(p.noteId),
      );
      await this.saveSettings();
    }
  }

  private async removeUncommittedMarkers(
    file: TFile,
    expected: string,
    keys: string[],
  ) {
    if (!keys.length) return;
    await this.app.vault.process(file, (current) => {
      if (current !== expected)
        throw new Error("The note changed. Marker cleanup skipped.");
      return removeForgeMarkers(current, keys);
    });
  }
  async pull(file: TFile) {
    if (this.running.has(file)) return;
    this.running.add(file);
    try {
      const summary = await this.pullChanges(this.connect(), file);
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
      this.running.delete(file);
    }
  }
  private shortKey(existing: Set<string>): string {
    let key: string;
    do {
      const values = crypto.getRandomValues(new Uint32Array(2));
      key = `${values[0]!.toString(36)}${values[1]!.toString(36)}`.slice(0, 10);
    } while (existing.has(key));
    existing.add(key);
    return key;
  }
}
