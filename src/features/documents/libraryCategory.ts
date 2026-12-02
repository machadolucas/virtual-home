import type { Route } from "next";
import { HOUSE_DOCUMENT_TYPES, type HouseDocumentType } from "@/domain/houseDocuments";

export const libraryCategories = {
  all: "All documents",
  house: "House documents",
  manuals: "Manuals",
  service: "Service records",
} as const;

export type LibraryCategory = keyof typeof libraryCategories;

export function readDrawingType(value: unknown): HouseDocumentType | undefined {
  return HOUSE_DOCUMENT_TYPES.find(type => type === value);
}

export function libraryHref(query: string, category: LibraryCategory, page = 1, drawing?: HouseDocumentType): Route {
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (category !== "all") params.set("category", category);
  if (category === "house" && drawing) params.set("drawing", drawing);
  if (page > 1) params.set("page", String(page));
  return params.size ? `/documents?${params}` : "/documents";
}

export function documentHitHref(id: string, matchPage: number | null, phrase: string): Route {
  const path = `/documents/${encodeURIComponent(id)}` as const;
  if (!matchPage) return path as Route;
  const query = new URLSearchParams({ page: String(matchPage), find: phrase.trim().slice(0, 200) });
  return `${path}?${query}` as Route;
}
