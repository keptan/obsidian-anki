import { requestUrl } from "obsidian";

export class AnkiError extends Error {
  constructor(
    message: string,
    readonly action: string,
    readonly deliveryUnknown = false,
  ) {
    super(message);
  }
}
type InvokeResponse<T> = { result: T; error: string | null };

export class AnkiClient {
  constructor(
    private readonly endpoint = "http://127.0.0.1:8765",
    private readonly timeoutMs = 10_000,
  ) {}

  async invoke<T>(
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    let timer: number | undefined;
    try {
      const request = requestUrl({
        url: this.endpoint,
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ action, version: 6, params }),
        throw: false,
      });
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(
          () =>
            reject(
              new AnkiError(
                `Timed out after ${this.timeoutMs}ms`,
                action,
                true,
              ),
            ),
          this.timeoutMs,
        );
      });
      const response = await Promise.race([request, timeout]);
      if (response.status < 200 || response.status >= 300)
        throw new AnkiError(`HTTP ${response.status}`, action, true);
      const body = response.json as InvokeResponse<T>;
      if (
        !body ||
        typeof body !== "object" ||
        !("result" in body) ||
        !("error" in body)
      )
        throw new AnkiError("Malformed AnkiConnect response", action, true);
      if (body.error) throw new AnkiError(body.error, action);
      return body.result;
    } catch (error) {
      if (error instanceof AnkiError) throw error;
      throw new AnkiError(
        error instanceof Error ? error.message : String(error),
        action,
        true,
      );
    } finally {
      if (timer !== undefined) window.clearTimeout(timer);
    }
  }

  version() {
    return this.invoke<number>("version");
  }
  createDeck(deck: string) {
    return this.invoke<number>("createDeck", { deck });
  }
  modelNames() {
    return this.invoke<string[]>("modelNames");
  }
  modelFieldNames(modelName: string) {
    return this.invoke<string[]>("modelFieldNames", { modelName });
  }
  modelFieldAdd(modelName: string, fieldName: string) {
    return this.invoke<null>("modelFieldAdd", { modelName, fieldName });
  }
  modelTemplates(modelName: string) {
    return this.invoke<Record<string, { Front: string; Back: string }>>(
      "modelTemplates",
      { modelName },
    );
  }
  updateModelTemplates(
    name: string,
    templates: Record<string, { Front: string; Back: string }>,
  ) {
    return this.invoke<null>("updateModelTemplates", {
      model: { name, templates },
    });
  }
  updateModelStyling(name: string, css: string) {
    return this.invoke<null>("updateModelStyling", { model: { name, css } });
  }
  createModel(params: Record<string, unknown>) {
    return this.invoke<number>("createModel", params);
  }
  cardsInfo(cards: number[]) {
    return this.invoke<AnkiCardInfo[]>("cardsInfo", { cards });
  }
  findCards(query: string) {
    return this.invoke<number[]>("findCards", { query });
  }
  findNotes(query: string) {
    return this.invoke<number[]>("findNotes", { query });
  }
  changeDeck(cards: number[], deck: string) {
    return cards.length
      ? this.invoke<null>("changeDeck", { cards, deck })
      : Promise.resolve(null);
  }
  storeMediaFile(filename: string, data: string) {
    return this.invoke<string>("storeMediaFile", {
      filename,
      data,
      deleteExisting: false,
    });
  }
  notesInfo(notes: number[]) {
    return notes.length
      ? this.invoke<(AnkiNote | null)[]>("notesInfo", { notes }).then((rows) =>
          rows.filter((row): row is AnkiNote => !!row?.noteId),
        )
      : Promise.resolve([]);
  }
  addNote(note: AnkiCreateNote) {
    return this.invoke<number | null>("addNote", { note });
  }
  canAddNotesWithErrorDetail(notes: AnkiCreateNote[]) {
    return this.invoke<{ canAdd: boolean; error: string | null }[]>(
      "canAddNotesWithErrorDetail",
      { notes },
    );
  }
  deleteNotes(notes: number[]) {
    return notes.length
      ? this.invoke<null>("deleteNotes", { notes })
      : Promise.resolve(null);
  }
  updateNoteFields(id: number, fields: Record<string, string>) {
    return this.invoke<null>("updateNoteFields", { note: { id, fields } });
  }
  updateNoteModel(
    id: number,
    modelName: string,
    fields: Record<string, string>,
    tags: string[],
  ) {
    return this.invoke<null>("updateNoteModel", {
      note: { id, modelName, fields, tags },
    });
  }
  addTags(notes: number[], tags: string) {
    return this.invoke<null>("addTags", { notes, tags });
  }
  removeTags(notes: number[], tags: string) {
    return this.invoke<null>("removeTags", { notes, tags });
  }
}

export interface AnkiCreateNote {
  deckName: string;
  modelName: string;
  fields: Record<string, string>;
  tags: string[];
  options: { allowDuplicate: boolean };
}
export interface AnkiNote {
  noteId: number;
  modelName: string;
  tags: string[];
  fields: Record<string, { value: string }>;
  cards?: number[];
}

export interface AnkiCardInfo {
  cardId: number;
  note: number;
  ord: number;
  reps: number;
}
