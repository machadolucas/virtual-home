ALTER TABLE `asset_ha_link` ADD `imported_device_name` text;
--> statement-breakpoint
-- Older imports have no explicit name source. Require both original creation receipts
-- and a device link created with the equipment. Do not infer identity from the title.
UPDATE asset_ha_link AS l
SET imported_device_name = a.name
FROM asset AS a
WHERE a.id = l.asset_id AND a.status IN ('installed','planned')
  AND l.link_kind='device' AND l.link_state IN ('active','renamed')
  AND l.created_at_ms=a.created_at_ms AND l.created_by IS a.created_by
  AND NOT EXISTS (SELECT 1 FROM asset_ha_link other
    WHERE other.asset_id=a.id AND other.id<>l.id AND other.link_kind='device')
  AND EXISTS (SELECT 1 FROM audit_log h WHERE h.entity_table='asset_ha_link' AND h.entity_id=l.id
    AND h.action='created' AND h.summary='linked device ' || a.name || ' as primary')
  AND EXISTS (SELECT 1 FROM audit_log h WHERE h.entity_table='asset' AND h.entity_id=a.id
    AND h.action='created' AND instr(h.summary,'created from Home Assistant device ' || a.name || ' with ')=1)
  AND NOT EXISTS (SELECT 1 FROM audit_log h WHERE h.entity_table='asset' AND h.entity_id=a.id
    AND h.action='updated' AND h.changes_json IS NOT NULL
    AND CASE WHEN json_valid(h.changes_json) THEN json_type(h.changes_json,'$.name') IS NOT NULL ELSE 1 END)
  AND NOT EXISTS (SELECT 1 FROM audit_log h WHERE h.entity_table='asset_ha_link' AND h.entity_id=l.id
    AND h.action IN ('ha_link_repaired','relinked'));
