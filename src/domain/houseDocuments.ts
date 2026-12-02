export const HOUSE_DOCUMENT_TYPES = ["general", "floor_plan", "electrical", "plumbing"] as const;
export type HouseDocumentType = typeof HOUSE_DOCUMENT_TYPES[number];

export const HOUSE_DOCUMENT_LABELS: Record<HouseDocumentType, string> = {
  general: "General",
  floor_plan: "Floor plan",
  electrical: "Electrical diagram",
  plumbing: "Plumbing diagram",
};

/** Search wording for an explicit filing choice, including the names used on paper drawings. */
export const HOUSE_DOCUMENT_TERMS: Record<HouseDocumentType, string> = {
  general: "General house documents",
  floor_plan: "House documents floor plans layouts blueprints",
  electrical: "House documents electrical diagrams wiring diagrams electrical plans",
  plumbing: "House documents plumbing diagrams pipe layouts plumbing plans",
};
