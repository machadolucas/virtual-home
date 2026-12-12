import "server-only";
import { z } from "zod";
import { and, eq, exists, or } from "drizzle-orm";
import type { Db } from "@/db/client";
import { attachment, attachmentLink, documentText } from "@/db/schema";
import { manualReminders, type ManualReminder } from "@/features/maintenance/excerptInterval";
import { EXTRACTOR_VERSION, MAX_PDF_PAGES, MAX_PDF_TEXT, type ExtractedPage } from "./text";

export function manualTaskKey(text: string) {
  return text.trim().normalize("NFC").toLowerCase().replace(/\s+/gu, " ").replace(/ (?:the|your) /, " ");
}

type Suggestion = {
  pages: number[];
  reminder: ManualReminder;
  conflictingPage?: number;
};
export type ManualIndex =
  | { status: "unavailable" | "pending" | "scan" | "failed" | "encrypted" }
  | { status: "ready" | "truncated"; suggestions: Suggestion[] };

// Keep a compact shortlist. Later pages still count when checking for contradictory intervals.
const MAX_SUGGESTIONS = 16;
const MAX_PAGE_LINKS = 3;
function edge(text: string, start: boolean) {
  const snippet = start ? text.slice(0, 500) : text.slice(-500);
  const sentences = snippet.trim().toLowerCase().replace(/\s+/gu, " ").split(/(?<=[.!?]) /u);
  return sentences.at(start ? 0 : -1)?.replace(/[.!?]$/u, "") ?? "";
}

/** Only called on demand. No PDF decoding, OCR, file transfer or database writes. */
export function readManualIndex(db: Db, fileId: string): ManualIndex {
  const manualLink = db.select({ id: attachmentLink.id }).from(attachmentLink).where(and(
    eq(attachmentLink.attachmentId, attachment.id), eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.role, "manual"),
  ));
  const row = db.select({ status: documentText.status, pages: documentText.pagesJson }).from(attachment)
    .leftJoin(documentText, and(eq(documentText.attachmentId, attachment.id),
      eq(documentText.sha256, attachment.sha256), eq(documentText.extractorVersion, EXTRACTOR_VERSION)))
    .where(and(eq(attachment.id, fileId), eq(attachment.mime, "application/pdf"),
      or(eq(attachment.kind, "manual"), exists(manualLink)))).get();
  if (!row) return { status: "unavailable" };
  if (!row.status || !row.pages) return { status: "pending" };
  if (row.status !== "ready" && row.status !== "truncated") return { status: row.status };

  let pages: ExtractedPage[];
  try {
    pages = z.array(z.object({ page: z.number().int().min(1).max(10_000), text: z.string() })).parse(JSON.parse(row.pages));
  } catch {
    // A corrupt search cache must not take down the equipment record or the original reader.
    return { status: "failed" };
  }
  const suggestions = new Map<string, Suggestion>();
  let partial = row.status === "truncated" || pages.length > MAX_PDF_PAGES;
  let remaining = MAX_PDF_TEXT;
  for (const [index, { page, text }] of pages.slice(0, MAX_PDF_PAGES).entries()) {
    remaining -= text.length;
    if (remaining < 0) { partial = true; break; }
    // A clipped instruction may be missing a qualifier. Never turn a prefix into a schedule.
    if (text.length > 64_000 || (row.status === "truncated" && index === pages.length - 1 && !/[.!?]\s*$/u.test(text))) {
      partial = true;
      continue;
    }
    const adjacent = { previous: edge(pages[index - 1]?.text ?? "", false), next: edge(pages[index + 1]?.text ?? "", true) };
    for (const reminder of manualReminders(text, adjacent)) {
      if (reminder.instruction.length > 400) { partial = true; continue; }
      const key = manualTaskKey(reminder.text);
      const prior = suggestions.get(key);
      if (!prior) {
        if (suggestions.size >= MAX_SUGGESTIONS) { partial = true; continue; }
        suggestions.set(key, { pages: [page], reminder });
      } else if (JSON.stringify(prior.reminder.choices ?? prior.reminder.interval) !== JSON.stringify(reminder.choices ?? reminder.interval)) {
        prior.conflictingPage ??= page;
      } else if (prior.pages.length < MAX_PAGE_LINKS && !prior.pages.includes(page)) {
        prior.pages.push(page);
      }
    }
  }
  return { status: partial ? "truncated" : "ready", suggestions: [...suggestions.values()] };
}
