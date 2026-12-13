import type { ManifestIndex } from "@/house/model/manifestIndex";
import type { Asset, AssetId } from "@/house/model/types";

export type TierName = "shell" | "site" | "structure" | "scan";

export interface Tier {
  name: TierName;
  assets: Asset[];
  /** Tier 0 blocks `interactive`; later tiers arrive during `enriching`. */
  blocksInteractive: boolean;
}

/** Structural element kinds; a `detail` asset made only of these belongs to the structure tier. */
const STRUCTURAL_KINDS = new Set([
  "truss",
  "beam",
  "footing",
  "slab",
  "slab-edge",
  "frame",
  "concrete",
]);

function isStructureAsset(index: ManifestIndex, asset: Asset): boolean {
  if (asset.kind !== "detail") return false;
  const kinds = new Set<string>();
  for (const e of index.manifest.elements)
    if (e.nodeRefs[0]?.assetId === asset.id) kinds.add(e.kind);
  return kinds.size > 0 && [...kinds].every((k) => STRUCTURAL_KINDS.has(k));
}

/**
 * Priority tiers.
 *
 * `loadByDefault` is honoured as the package's statement of *which* assets are part of the default
 * set; the split into tiers is a client-side **scheduling** decision so the shell can go
 * interactive before the heavy structure geometry arrives. Documented in `docs/model-contract.md`.
 */
export function planTiers(index: ManifestIndex): Tier[] {
  const shell: Asset[] = [];
  const site: Asset[] = [];

  for (const asset of index.manifest.assets) {
    if (asset.kind === "scan-reference" || isStructureAsset(index, asset)) continue;
    if (asset.kind === "terrain") {
      site.push(asset);
      continue;
    }
    shell.push(asset);
  }

  return [
    { name: "shell", assets: shell.filter((a) => a.loadByDefault), blocksInteractive: true },
    { name: "site", assets: site.filter((a) => a.loadByDefault), blocksInteractive: false },
  ];
}

export function scanTier(index: ManifestIndex): Tier {
  return {
    name: "scan",
    assets: index.manifest.assets.filter((a) => a.kind === "scan-reference"),
    blocksInteractive: false,
  };
}

export function structureTier(index: ManifestIndex): Tier {
  return {
    name: "structure",
    assets: index.manifest.assets.filter((a) => isStructureAsset(index, a)),
    blocksInteractive: false,
  };
}

export const assetUrl = (base: string, assetId: AssetId, fingerprint: string): string =>
  `${base}/assets/${encodeURIComponent(assetId)}?v=${encodeURIComponent(fingerprint)}`;
