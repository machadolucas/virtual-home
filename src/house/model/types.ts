/**
 * Inferred manifest types plus the id aliases used throughout the viewer.
 *
 * The design note asked for *branded* ids. They are plain string aliases here: manifest data
 * arrives from zod as plain strings, and every id also travels through the URL, the DOM
 * (`data-*`), the store and the database, so a nominal brand would only add casts at every
 * boundary without catching a real class of bug (ids are never arithmetic and never mixed with
 * user text). The aliases still document intent at every signature. Deviation recorded in
 * `docs/model-contract.md`.
 */
import type { DuctFitting } from "@/domain/ductFitting";
import type { ExteriorAirStream } from "@/domain/airStream";
import type { FlowBasis, FlowDirection, FlowState } from "@/domain/routeFlow";
import type { InfraMedium } from "@/db/schema/infrastructure";
import type { z } from "zod";
import type {
  AssetKindSchema,
  AssetSchema,
  BuildingSchema,
  CertaintySchema,
  CoordinateSystemSchema,
  ElementKindSchema,
  ElementSchema,
  FloorSchema,
  IssueSchema,
  IssueSeveritySchema,
  ManifestSchema,
  NodeRefSchema,
  RoomKindSchema,
  RoomSchema,
  SourceSchema,
  SurfaceKindSchema,
  SurfaceSchema,
} from "./schema";
import type { SolarPanelConfig } from "./solarPanel";
import type { EquipmentSize } from "./equipmentSize";

export type Manifest = z.infer<typeof ManifestSchema>;
export type Building = z.infer<typeof BuildingSchema>;
export type Floor = z.infer<typeof FloorSchema>;
export type Room = z.infer<typeof RoomSchema>;
export type Asset = z.infer<typeof AssetSchema>;
export type Element = z.infer<typeof ElementSchema>;
export type Surface = z.infer<typeof SurfaceSchema>;
export type Source = z.infer<typeof SourceSchema>;
export type Issue = z.infer<typeof IssueSchema>;
export type NodeRef = z.infer<typeof NodeRefSchema>;
export type CoordinateSystem = z.infer<typeof CoordinateSystemSchema>;

export type Certainty = z.infer<typeof CertaintySchema>;
export type RoomKind = z.infer<typeof RoomKindSchema>;
export type SurfaceKind = z.infer<typeof SurfaceKindSchema>;
export type ElementKind = z.infer<typeof ElementKindSchema>;
export type AssetKind = z.infer<typeof AssetKindSchema>;
export type IssueSeverity = z.infer<typeof IssueSeveritySchema>;

export type SurfaceId = string;
export type RoomId = string;
export type FloorId = string;
export type BuildingId = string;
export type ElementId = string;
export type AssetId = string;
export type PlacementId = string;
export type RouteId = string;

export const FURNISHING_KINDS = [
  "sofa", "sofa_l", "bed_single", "bed_double", "bedside_table", "chair",
  "dining_table", "computer_desk", "bicycle", "shelves", "cabinet",
  "kitchen_counter", "rug", "bench",
  "tv_rack", "stool", "outdoor_wheelie_bin",
] as const;
export type FurnishingKind = (typeof FURNISHING_KINDS)[number];

/** A lightweight visual record. It deliberately has no equipment, HA, document or task identity. */
export interface Furnishing {
  id: string;
  modelId: string;
  kind: FurnishingKind;
  name: string;
  position: Vec3;
  rotationYDeg: number;
  widthM: number;
  depthM: number;
  heightM: number;
  floorId: FloorId;
  roomId: RoomId | null;
}

export type PlacementEntityRole =
  | "primary"
  | "status"
  | "control"
  | "power"
  | "battery_level"
  | "diagnostic"
  | "other";

/** Current HA identity and display metadata for one entity linked to placed equipment. */
export interface PlacementLinkedEntity {
  entityId: string;
  /** Stable HA identity. Older placement responses only carried the current entity ID. */
  registryId?: string;
  role: PlacementEntityRole;
  /** Whether this was linked directly or merely discovered through a whole-device link. */
  source?: "entity" | "device";
  /** Absent on ordinary readings and older placement responses. */
  entityCategory?: string;
  name: string | null;
  deviceClass: string | null;
  unit: string | null;
}

/** Plain-tuple axis-aligned box. Kept three-free so framing stays unit-testable in Node. */
export interface Box {
  min: [number, number, number];
  max: [number, number, number];
}

export type Vec3 = [number, number, number];
export type Vec2 = [number, number];

/** Presentation grouping: a floor id, plus the two pseudo-groups the package needs. */
export type ExplodeGroup = string;
export const SITE_GROUP = "site";
export const ROOF_GROUP = "roof";

/** What the user has selected. Only ids ever enter the store. */
export type Selection =
  | { kind: "room"; id: RoomId }
  | { kind: "surface"; id: SurfaceId }
  | { kind: "element"; id: ElementId }
  | { kind: "floor"; id: FloorId }
  | { kind: "building"; id: BuildingId }
  | { kind: "equipment"; id: PlacementId }
  | { kind: "route"; id: RouteId }
  | { kind: "routePoint"; id: string }
  | { kind: "annotation"; id: string };

export type LayerId =
  | "structure"
  | "scanReferences"
  | "yard"
  | "outdoor"
  | "equipment"
  | "trees"
  | "furnishings"
  | "routes"
  | "annotations";

export const ALL_LAYERS: readonly LayerId[] = [
  "structure",
  "scanReferences",
  "yard",
  "outdoor",
  "equipment",
  "trees",
  "furnishings",
  "routes",
  "annotations",
];

export const DEFAULT_LAYERS: Record<LayerId, boolean> = {
  structure: false,
  scanReferences: false,
  yard: true,
  outdoor: true,
  equipment: true,
  trees: true,
  furnishings: true,
  // On, because it now controls something: while nothing read this flag the lines were drawn
  // anyway, so `false` described the screen incorrectly in the one direction that matters.
  routes: true,
  annotations: true,
};

/** A placed piece of equipment. Coordinates are always **physical** metres, never exploded. */
export interface Placement {
  /** Unsaved atomic creation metadata; omitted from server responses. */
  newTree?: {name:string;notes:string|null};
  newEquipment?: {name:string;notes:string|null;category:import("@/db/schema/assets").AssetCategory};
  id: PlacementId;
  placementKind?: import("@/db/schema/assets").PlacementKind;
  /** Current, reconciled marker, including its access panel or separate control. */
  isCurrentPlacement?: boolean;
  /** Confirmed database room assignment returned after a placement write, including new equipment. */
  assignedRoomId?: RoomId | null;
  modelId: string;
  equipmentId: string;
  /** Equipment model metadata used to select the optical guide; never inferred from its name. */
  modelName?: string | null;
  /** Read-only optical profile for the linked light. */
  lightProfile?: import("./lightProfiles").LightProfile;
  name: string;
  position: Vec3;
  rotationYDeg: number;
  /** Physical beam direction; null/absent uses the fixture default. */
  lightAim?: { yawDeg: number; pitchDeg: number } | null;
  /** Physical LED-bar length in metres; null/absent uses the symbol's default. */
  ledLengthM?: number | null;
  /** Physical detection reach in metres; null/absent uses the symbol's default. */
  detectionRangeM?: number | null;
  /** Physical tree height in metres; null/absent uses the five-metre default. */
  treeHeightM?: number | null;
  /** Physical dimensions for explicitly resizable equipment, currently outdoor wood storage. */
  equipmentSize?: EquipmentSize | null;
  /** Physical panel dimensions and roof-relative tilt. Present only for solar-panel symbols. */
  solarPanel?: SolarPanelConfig | null;
  mount: PlacementMount;
  floorId: FloorId;
  roomId: RoomId | null;
  surfaceId: SurfaceId | null;
  locationNote: string;
  photoId: string | null;
  entityId: string | null;
  /** Every direct entity link. Optional while old/local placement caches age out. */
  linkedEntities?: PlacementLinkedEntity[];
  /** Chosen silhouette, or `null` to let the view infer one. See `scene/symbols.ts`. */
  symbol: string | null;
  /** The equipment's category, read-only — only used to infer a symbol when none was chosen. */
  category: string | null;
}

/**
 * How a placement is attached. All four kinds the database and the endpoint already accepted —
 * the workspace used to know only `floor` and `wall`, which is why an eave spot or anything on a
 * ceiling could not be expressed here even though the row could hold it.
 *
 * `height` means metres above the resolved room's own floor for `floor`/`wall`/`free`, and metres
 * *below* the surface for `ceiling` (the drop of a pendant, or the recess of a downlight).
 */
export type PlacementMount =
  | { kind: "floor"; height: number }
  | { kind: "wall"; surfaceId: SurfaceId; height: number; offset: number }
  | { kind: "ceiling"; surfaceId: SurfaceId; height: number; offset: number }
  | { kind: "free"; height: number; surfaceId?: SurfaceId };

export type RouteSystem =
  | "ventilation"
  | "water"
  | "electrical"
  | "network"
  | "heating"
  | "drainage"
  | "other";

export type RouteKind =
  | "duct"
  | "pipe"
  | "cable"
  | "valve"
  | "outlet"
  | "switch"
  | "junction"
  | "access-point"
  | "other";

export type RouteCertainty = "measured" | "observed" | "inferred" | "unknown";
export type RouteLifecycle = "planned" | "installed" | "removed";

export interface RouteEndpoint {
  kind: "equipment" | "surface" | "free";
  placementId?: PlacementId;
  surfaceId?: SurfaceId;
  uv?: Vec2;
}

export interface RoutePointPlace { floorId: FloorId | null; roomId: RoomId | null }

export interface Route {
  id: RouteId;
  modelId: string;
  name: string;
  system: RouteSystem;
  kind: RouteKind;
  /** Physical site coordinates, metres. Presentation transforms are never stored. */
  points: Vec3[];
  /** Per-vertex place, including the destination of a cross-floor riser. Older local drafts
   * without this array use the outgoing span's place as a compatibility fallback. */
  pointPlaces?: RoutePointPlace[];
  /** A missing ID identifies a new, unsaved vertex. */
  pointIds?: Array<string | null>;
  pointKinds?: Array<"vertex" | "junction" | "valve" | "outlet" | "penetration">;
  /** One entry per span: `points.length - 1` entries. */
  segments: RoutePointPlace[];
  certainty: RouteCertainty;
  /** Independent of evidence type: an observed run can still have an estimated path. */
  isEstimated?: boolean;
  lifecycle: RouteLifecycle;
  medium?: InfraMedium;
  /** Forward follows the stored point sequence. */
  flowDirection?: FlowDirection;
  flowBasis?: FlowBasis;
  airStream?: ExteriorAirStream | null;
  ductFitting?: DuctFitting | null;
  flowState?: FlowState;
  needsReconciliation?: boolean;
  widthM?: number;
  diameterM?: number;
  depthM?: number;
  offsetFrom?: { surfaceId: SurfaceId; kind: "wall" | "floor" | "ceiling"; offsetM: number };
  endpoints: RouteEndpoint[];
  fromEndpointId?: string | null;
  toEndpointId?: string | null;
  installedAt?: string;
  removedAt?: string;
  renovationId?: string;
  photoIds: string[];
  note?: string;
}

export type ViewMode = "overview" | "floor" | "plan" | "section";
export type Projection = "perspective" | "ortho";
/** Sims-style shell presentation, kept separate from camera and floor focus. */
export type WallMode = "cut" | "contextual" | "up" | "closed";

export interface VerticalCut {
  axis: "x" | "z";
  v: number;
  sign: 1 | -1;
}

export interface LoadPhaseCounts {
  loaded: number;
  total: number;
}

export type LoadPhase =
  | "idle"
  | "validating"
  | "loading"
  | "interactive"
  | "enriching"
  | "ready"
  | "degraded"
  | "failed";
