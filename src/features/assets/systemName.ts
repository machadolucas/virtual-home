/** Keep accents meaningful while treating equivalent Unicode, case and spacing alike. */
export function systemNameKey(name: string): string {
  return name.normalize().trim().replace(/\s+/gu, " ").toLowerCase();
}
