/** Treat printed line breaks and layout spacing as one space when comparing PDF phrases. */
export function collapsePdfWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}
