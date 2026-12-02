"use client";
import { useEffect, useState } from "react";
import { CONSUMABLE_ROLE_LABEL } from "@/features/assets/labels";
import { formatQuantity } from "@/features/inventory/units";
import type { EquipmentSupply } from "@/server/queries/maintenance/equipmentSupplies";
import { Button } from "@/ui";

type SupplyRead = { rows: EquipmentSupply[] } | { error: string };

/** The caller keys this panel by account and equipment, and unmounts it while the editor is parked. */
export function EquipmentMaterialChoices({ accountId, assetId, name, added, onAdd }: {
  accountId: string;
  assetId: string;
  name: string;
  added: ReadonlySet<string>;
  onAdd: (supply: EquipmentSupply) => void;
}) {
  const [result, setResult] = useState<SupplyRead | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      try {
        const response = await fetch(`/api/equipment/${encodeURIComponent(assetId)}/maintenance-supplies`, {
          signal: controller.signal, cache: "no-store", headers: { "x-vh-account": accountId },
        });
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) {
          setResult({ error: "Sign back into the account that opened this editor to load its saved supplies." });
          return;
        }
        if (!response.ok) throw new Error("read failed");
        const rows: EquipmentSupply[] = await response.json();
        if (!controller.signal.aborted) setResult({ rows });
      } catch {
        if (!controller.signal.aborted) setResult({ error: "Couldn’t load the supplies saved for this equipment." });
      }
    }
    void read();
    return () => controller.abort();
  }, [assetId, accountId, attempt]);

  if (!result) return <p role="status" className="text-sm text-ink-3">Loading supplies for {name}…</p>;
  if ("error" in result) return <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
    <span role="alert">{result.error}</span>
    <Button size="sm" onClick={() => { setResult(null); setAttempt(value => value + 1); }}>Retry saved supplies</Button>
  </div>;
  if (!result.rows.length) return null;
  return <section aria-label={`Supplies saved for ${name}`} className="mb-4 space-y-2">
    <p className="text-sm font-medium">Supplies saved for {name}</p>
    <ul className="space-y-2">
      {result.rows.map(row => {
        const quantity = formatQuantity(row.qtyMilli, row.unit, row.isKit);
        const description = [CONSUMABLE_ROLE_LABEL[row.role], row.spec, row.productCode].filter(Boolean).join(" · ");
        return <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="min-w-0 break-words">{row.name} · {quantity}<span className="block text-xs text-ink-3">{description}</span></span>
          {added.has(row.partId) ? <span className="text-xs text-ink-3">Already added</span> :
            <Button size="sm" className="min-h-11 md:min-h-8" aria-label={`Add ${quantity} of ${row.name} as ${CONSUMABLE_ROLE_LABEL[row.role]}`}
              onClick={() => onAdd(row)}>Add to this work</Button>}
        </li>;
      })}
    </ul>
  </section>;
}
