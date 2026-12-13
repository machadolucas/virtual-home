import "server-only";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { haEntity } from "@/db/schema";
import { placementLightEntity } from "@/house/model/equipmentLight";
import type { LightProfile, ModelLightProfile } from "@/house/model/lightProfiles";
import type { PlacementLinkedEntity } from "@/house/model/types";
import { equipmentModels, type EquipmentModel } from "../assets/haProduct";

type CatalogueProduct = [identifiers: string, values: Omit<ModelLightProfile, "source">];

const HUE: CatalogueProduct[] = [
  ["8720169392540 9290042357", { label: "Philips Hue GU10", lumens: 345, peakCandela: 550, beamDeg: 36 }],
  ["LWG004 9290019535", { label: "Philips Hue GU10", lumens: 400, peakCandela: 920, beamDeg: 34 }],
  ["929003666901 9290036669", { label: "Philips Hue GU10", lumens: 400, peakCandela: 794, beamDeg: 40 }],
  ["929001953301 9290019533", { label: "Philips Hue GU10", lumens: 350, peakCandela: 520, beamDeg: 42 }],
  ["929001953101 9290019531", { label: "Philips Hue GU10", lumens: 350, warmLumens: 230, peakCandela: 470, beamDeg: 43 }],
  ["929001821618 9290018216A 9290018216 8719514328242 929002489802 9290022166 LCA001 9290012573A LCT015",
    { label: "Philips Hue E27", lumens: 806 }],
  ["9290024896", { label: "Philips Hue E27", lumens: 806, warmLumens: 570 }],
  ["9290022944 LTE002", { label: "Philips Hue E14", lumens: 470, warmLumens: 320 }],
  ["3261030P7", { label: "Philips Hue Being", lumens: 2400 }],
  ["929003056701", { label: "Philips Hue Adore", lumens: 2900, warmLumens: 2750 }],
  ["929003056801", { label: "Philips Hue Adore mirror", lumens: 2550, warmLumens: 2400 }],
  ["915005997001", { label: "Philips Hue Enrave XL", lumens: 6100, warmLumens: 4750 }],
  ["4080248U9", { label: "Philips Hue Signe", lumens: 2000 }],
  ["8718699703424", { label: "Philips Hue LightStrip", lumens: 1700, warmLumens: 1140, referenceLengthM: 2 }],
];

const IKEA: CatalogueProduct[] = [
  ["LED1935C3", { label: "IKEA TRÅDFRI E14", lumens: 250 }],
  ["L2208", { label: "IKEA L2208", lumens: 5100 }],
  ["T2037", { label: "IKEA T2037", lumens: 2000 }],
  ["36871", { label: "IKEA KAJPLATS GU10", lumens: 470, beamDeg: 46 }],
];

function catalogueIndex(products: CatalogueProduct[]) {
  const index = new Map<string, ModelLightProfile>();
  for (const [identifiers, values] of products) {
    const profile: ModelLightProfile = { source: "model", ...values };
    for (const identifier of identifiers.split(" ")) index.set(identifier, profile);
  }
  return index;
}

const hue = catalogueIndex(HUE);
const ikea = catalogueIndex(IKEA);

function match(index: ReadonlyMap<string, ModelLightProfile>, value: string | null) {
  const profiles = new Set((value?.toUpperCase().match(/[A-Z0-9]+/g) ?? [])
    .map(token => index.get(token)).filter(profile => profile !== undefined));
  return profiles.size === 1 ? [...profiles][0] : undefined;
}

function modelProfile(model: EquipmentModel): ModelLightProfile | undefined {
  const maker = model.manufacturer?.trim().toLowerCase();
  if (!maker) return undefined;
  const index = /^ikea(?: of sweden)?$/.test(maker) ? ikea :
    /^(?:philips(?: hue)?|signify(?: netherlands b\.?v\.?)?)$/.test(maker) ? hue : null;
  if (!index) return undefined;
  const code = match(index, model.modelCode);
  const name = match(index, model.modelName);
  return code && name && code !== name ? undefined : code ?? name;
}

/** Match the current light registry identity to the same unambiguous linked physical device. */
export function placementLightProfiles(
  db: Db,
  links: ReadonlyMap<string, readonly PlacementLinkedEntity[]>,
): Map<string, LightProfile> {
  const lights = new Map<string, string>();
  const profiles = new Map<string, LightProfile>();
  for (const [assetId, entities] of links) {
    const light = placementLightEntity(entities[0]?.entityId, entities);
    if (!light) continue;
    profiles.set(assetId, { source: "estimated" });
    if (light.registryId) lights.set(assetId, light.registryId);
  }
  if (!lights.size) return profiles;

  const devices = new Map(db.select({ registryId: haEntity.registryId, deviceId: haEntity.deviceId })
    .from(haEntity)
    .where(and(inArray(haEntity.registryId, [...new Set(lights.values())]),
      eq(haEntity.domain, "light"), isNull(haEntity.removedAtMs), isNull(haEntity.disabledBy)))
    .all().map(row => [row.registryId, row.deviceId]));
  const models = equipmentModels(db, [...lights.keys()]);
  for (const [assetId, registryId] of lights) {
    const model = models.get(assetId);
    if (!model?.haDeviceId || model.haDeviceId !== devices.get(registryId)) continue;
    const profile = modelProfile(model);
    if (profile) profiles.set(assetId, profile);
  }
  return profiles;
}
