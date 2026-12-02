import type { Route } from "next";

export const libraryCategories = {
  all: "All documents",
  house: "House documents",
  manuals: "Manuals",
  service: "Service records",
} as const;

export type LibraryCategory = keyof typeof libraryCategories;

export function libraryHref(query: string, category: LibraryCategory, page = 1): Route {
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (category !== "all") params.set("category", category);
  if (page > 1) params.set("page", String(page));
  return params.size ? `/documents?${params}` : "/documents";
}
