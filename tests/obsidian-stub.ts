import { vi } from "vitest";
export const requestUrl = vi.fn();
export const htmlToMarkdown = (html: string) => html
  .replace(/<br\s*\/?\s*>/gi, "\n")
  .replace(/<\/p>\s*<p>/gi, "\n")
  .replace(/<em>(.*?)<\/em>/gi, "*$1*")
  .replace(/<strong>(.*?)<\/strong>/gi, "**$1**")
  .replace(/<[^>]+>/g, "")
  .trim();
