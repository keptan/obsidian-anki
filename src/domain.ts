export type CardKind = "basic" | "reversed" | "spaced" | "cloze";

export interface SourceRange {
  start: number;
  end: number;
  line: number;
}

export interface ParsedCard {
  key?: string;
  /** Note ID written by the older Obsidian-to-Anki workflow. */
  legacyId?: number;
  kind: CardKind;
  front: string;
  back: string;
  tags: string[];
  context: string[];
  range: SourceRange;
  markerOffset: number;
  sourceStyle: "inline" | "tagged" | "cloze";
  sourceTag?: string;
}

export interface ParsedDocument {
  cards: ParsedCard[];
  deck?: string;
  globalTags: string[];
  diagnostics: { line: number; message: string }[];
}

export interface CardSnapshot {
  kind: CardKind;
  front: string;
  back: string;
  tags: string[];
}
export interface StoredCard {
  noteId: number;
  fingerprint: string;
  deck?: string;
  source?: CardSnapshot;
  remote?: CardSnapshot;
  filePath?: string;
  /** Older Anki tags retained until the next explicit tag edit. */
  preservedTags?: string[];
}
export interface PluginState {
  version: 1;
  pendingTransfers?: PendingTransfer[];
  cards: Record<string, StoredCard>;
}

export interface PendingTransfer {
  key: string;
  noteId: number;
  cards: { cardId: number; ord: number; reps: number }[];
  baseline?: StoredCard;
  oldModel: string;
  target: string;
}
