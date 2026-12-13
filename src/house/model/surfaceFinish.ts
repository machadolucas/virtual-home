import { z } from "zod";
import type { ManifestIndex } from "./manifestIndex";
import type { Room, Surface } from "./types";

export const FINISH_KINDS = [
  "plain", "paint", "plaster", "pine", "cladding", "tile", "tile-dark-grout", "stone", "brick",
  "concrete", "asphalt", "grass", "roof",
] as const;
export type FinishKind = (typeof FINISH_KINDS)[number];

/** Number of individual boards, tiles or courses in a generated texture repeat. */
export const FINISH_REPEATS: Partial<Record<FinishKind, [number, number]>> = {
  pine: [2, 18],
  cladding: [6, 1],
  tile: [4, 4],
  "tile-dark-grout": [4, 4],
  stone: [4, 4],
  brick: [3, 8],
  roof: [6, 6],
};

export const FINISH_SCALE_MIN_M = 0.01;
export const FINISH_SCALE_MAX_M = 30;
export const SurfaceFinishSchema = z.object({
  kind: z.enum(FINISH_KINDS),
  widthM: z.number().min(FINISH_SCALE_MIN_M).max(FINISH_SCALE_MAX_M),
  heightM: z.number().min(FINISH_SCALE_MIN_M).max(FINISH_SCALE_MAX_M),
  rotationDeg: z.number().min(-360).max(360),
});
export type SurfaceFinish = z.infer<typeof SurfaceFinishSchema>;

const PATTERN_SIZE_M: Record<FinishKind, readonly [width: number, height: number]> = {
  plain: [1, 1],
  paint: [0.6, 0.6],
  plaster: [0.65, 0.65],
  pine: [1.8, 0.145],
  cladding: [0.16, 2.4],
  tile: [0.3, 0.3],
  "tile-dark-grout": [0.3, 0.3],
  stone: [0.55, 0.55],
  brick: [0.25, 0.075],
  concrete: [1, 1],
  asphalt: [1, 1],
  grass: [1, 1],
  roof: [0.33, 0.36],
};

export function defaultFinish(kind: FinishKind): SurfaceFinish {
  const [widthM, heightM] = PATTERN_SIZE_M[kind];
  return { kind, widthM, heightM, rotationDeg: 0 };
}

export function sameFinish(a: SurfaceFinish | null | undefined, b: SurfaceFinish | null | undefined): boolean {
  return a === b || (!!a && !!b &&
    a.kind === b.kind && a.widthM === b.widthM && a.heightM === b.heightM &&
    a.rotationDeg === b.rotationDeg);
}

const WET_ROOM = /\b(?:bath(?:\s*room)?s?|shower(?:\s*room)?s?|wash\s*rooms?|wet\s*rooms?|laundry(?:\s*room)?s?|toilets?|wc|kylpyhuone\w*|kph|pesuhuone\w*|ph|suihku\w*|märkätila\w*|kodinhoitohuone\w*|khh|pesutupa\w*)\b/u;
const SAUNA = /\bsauna\w*\b/u;
const EXTERIOR_WALL_FACES = new Set(["exterior", "exterior-wall", "facade"]);
const GROUND_FACES = new Set(["ground", "terrain", "paving", "walkway", "driveway", "asphalt", "grass", "lawn"]);

function roomFinish(surface: Surface, room: Room): FinishKind {
  const names = [room.name, room.nameFi, ...room.aliases].join(" ").toLowerCase();
  if (room.kind === "void" || room.kind === "attic") return "plain";
  const sauna = SAUNA.test(names);
  const wet = WET_ROOM.test(names);
  if (surface.kind === "floor") return wet || sauna ? "tile" : "pine";
  if (surface.kind === "wall") return sauna ? "cladding" : wet ? "tile" : "paint";
  if (surface.kind === "ceiling") return sauna ? "cladding" : "paint";
  return "plain";
}

export function automaticFinish(surface: Surface, index: ManifestIndex): SurfaceFinish {
  const element = surface.elementId ? index.elements.get(surface.elementId) : undefined;
  if (element?.kind === "scan-reference" || surface.nodeRefs.some(({ assetId }) =>
    index.assets.get(assetId)?.kind === "scan-reference"
  )) return defaultFinish("plain");

  const faceHint = typeof surface.materialHint === "string" ? surface.materialHint.trim().toLowerCase() : "";
  if (surface.kind === "other" && faceHint === "pine") return defaultFinish("pine");
  if ((surface.kind === "floor" || surface.kind === "wall") &&
      (faceHint === "ceramic tile, dark grey grout" || faceHint === "tile-dark-grout"))
    return defaultFinish("tile-dark-grout");

  const role = surface.role?.toLowerCase() ?? "";
  const material = [
    surface.materialHint, surface.material, element?.properties?.materialHint, element?.properties?.material,
  ].find((hint) => typeof hint === "string")?.toLowerCase() ?? "";
  if (EXTERIOR_WALL_FACES.has(role) && (!element || element.kind === "exterior-wall" || element.kind === "dormer")) {
    if (/\b(?:brick|tiili\w*)\b/u.test(material)) return defaultFinish("brick");
    if (/\b(?:stone|natural rock|kivi\w*)\b/u.test(material)) return defaultFinish("stone");
    if (/\b(?:concrete|betoni\w*)\b/u.test(material)) return defaultFinish("concrete");
    const covering = material.replace(/\b(?:timber|wood) fram(?:e|ing)\b/gu, "");
    if (/\b(?:wood|timber|board\w*|cladding|lauta\w*|puuverhous)\b/u.test(covering))
      return defaultFinish("cladding");
    return defaultFinish("plaster");
  }

  if (element?.kind === "roof" && (role === "roof" || role === "roof-slope"))
    return defaultFinish("roof");
  if (role === "plinth" || role === "foundation") return defaultFinish("concrete");
  if (GROUND_FACES.has(role) && (!element || element.kind === "terrain" || element.kind === "paving")) {
    if (role === "asphalt" || /\b(?:asphalt|asfaltti\w*)\b/u.test(role + " " + material))
      return defaultFinish("asphalt");
    if (role === "lawn" || role === "grass" || /\b(?:grass|lawn|nurmi\w*)\b/u.test(material))
      return defaultFinish("grass");
    if (/\b(?:concrete|betoni\w*)\b/u.test(material)) return defaultFinish("concrete");
    if (role === "paving" || element?.kind === "paving" || /\b(?:stone|paving|kiveys\w*)\b/u.test(material))
      return defaultFinish("stone");
    if (role === "ground" || role === "terrain") return defaultFinish("grass");
  }

  const room = surface.roomId ? index.rooms.get(surface.roomId) : undefined;
  // A floor or wall face can identify its finish separately from the wall's construction.
  if (surface.kind === "floor" || surface.kind === "wall") {
    const face = [surface.materialHint, surface.material].find(value => typeof value === "string") ?? "";
    if (/\b(?:tiles?|tiled|ceramic|porcelain|kaakeli\w*|laatta\w*)\b/iu.test(face)) return defaultFinish("tile");
    if (surface.kind === "floor" && /\b(?:pine|floorboards?|mänty\w*)\b/iu.test(face)) return defaultFinish("pine");
    if (/\b(?:concrete|betoni\w*)\b/iu.test(face)) return defaultFinish("concrete");
  }
  return defaultFinish(room ? roomFinish(surface, room) : "plain");
}
