import { sql } from "drizzle-orm";
import { asset } from "./schema/assets";

/** A mapped floor identifies the marker's reference level. It can also contain outdoor positions. */
export const equipmentMappedLocationId = sql<string | null>`(
  select place.id
  from asset_placement p
  join household_setting h on h.id = 'household' and h.current_model_revision_id = p.model_revision_id
  join model_revision r on r.id = p.model_revision_id and r.model_id = h.current_model_id and r.status = 'current'
  join model_node n on n.revision_id = r.id and n.node_id = p.model_node_id and n.kind in ('room','floor')
  join location place on place.model_revision_id = r.id and place.model_node_id = n.node_id
    and place.kind = n.kind and place.needs_reconciliation = 0
  where p.asset_id = ${asset.id} and p.placement_kind = 'body' and p.needs_reconciliation = 0
    and ${asset.isVirtual} = 0 and ${asset.replacedByAssetId} is null and ${asset.status} in ('planned','installed')
    and ((p.pos_x is not null and p.pos_y is not null and p.pos_z is not null)
      or (n.kind = 'room' and p.pos_x is null and p.pos_y is null and p.pos_z is null))
)`;

export const equipmentDirectoryLocationId = sql<string | null>`coalesce(${asset.locationId}, ${equipmentMappedLocationId})`;
