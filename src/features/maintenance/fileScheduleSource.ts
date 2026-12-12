/** Include the originating unit in the draft key, never in the saved file citation. */
export function parseFilePage(value: string) {
  const match = /^([a-zA-Z0-9_-]{1,64}):(file|[1-9]\d{0,4})(?::([a-zA-Z0-9_-]{1,64}))?$/.exec(value);
  if (!match || !match[1]) return null;
  const page = match[2] === "file" ? null : Number(match[2]);
  return page !== null && page > 10_000 ? null : { fileId: match[1], page, fromEquipmentId: match[3] };
}

export function fileScheduleHref(fileId: string, page: number | null, origins: string[] = []) {
  const unit = origins[0];
  const key = `${fileId}:${page ?? "file"}`;
  // A malformed origin must not silently switch a draft to the last remaining unit.
  const filePage = !origins.length ? key : origins.length === 1 && unit && /^[a-zA-Z0-9_-]{1,64}$/.test(unit)
    ? `${key}:${unit}` : "";
  return `/plans/new?${new URLSearchParams({ filePage })}` as const;
}

export function citedFileHref(fileId: string, page: number | null, fromEquipmentId?: string) {
  const params = new URLSearchParams();
  if (page !== null) params.set("page", String(page));
  if (fromEquipmentId) params.set("fromEquipment", fromEquipmentId);
  return `/documents/${encodeURIComponent(fileId)}${params.size ? `?${params}` : ""}` as const;
}
