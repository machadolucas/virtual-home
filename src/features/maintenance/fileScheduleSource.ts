/** A single query value gives each cited page its own parked schedule draft. */
export function parseFilePage(value: string) {
  const match = /^([a-zA-Z0-9_-]{1,64}):(file|[1-9]\d{0,4})$/.exec(value);
  if (!match || !match[1]) return null;
  const page = match[2] === "file" ? null : Number(match[2]);
  return page !== null && page > 10_000 ? null : { fileId: match[1], page };
}

export function fileScheduleHref(fileId: string, page: number | null) {
  return `/plans/new?${new URLSearchParams({ filePage: `${fileId}:${page ?? "file"}` })}` as const;
}

export function citedFileHref(fileId: string, page: number | null) {
  return `/documents/${encodeURIComponent(fileId)}${page === null ? "" : `?page=${page}`}` as const;
}
