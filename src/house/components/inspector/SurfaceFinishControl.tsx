"use client";
import { useId, useState } from "react";
import {
  FINISH_KINDS,
  FINISH_REPEATS,
  FINISH_SCALE_MAX_M,
  FINISH_SCALE_MIN_M,
  automaticFinish,
  defaultFinish,
  type FinishKind,
  type SurfaceFinish,
} from "@/house/model/surfaceFinish";
import type { ManifestIndex } from "@/house/model/manifestIndex";
import type { Surface } from "@/house/model/types";
import { useHouseStore } from "../../hooks/useHouseStore";

export const FINISH_LABELS: Record<FinishKind, string> = {
  plain: "Plain",
  paint: "Paint",
  plaster: "Plaster",
  pine: "Pine boards",
  cladding: "Timber cladding",
  tile: "Matte ceramic tile",
  "tile-dark-grout": "Matte ceramic tile · dark grout",
  stone: "Stone",
  brick: "Brick",
  concrete: "Concrete",
  asphalt: "Asphalt",
  grass: "Grass",
  roof: "Roof tiles",
};

export function FinishSwatch({ finish, color }: { finish: SurfaceFinish; color: string }) {
  const [columns, rows] = FINISH_REPEATS[finish.kind] ?? [1, 1];
  const size = (metres: number) => Math.min(180, Math.max(5, metres * 35));
  return (
    <span
      aria-hidden="true"
      className="relative isolate block h-8 w-11 shrink-0 overflow-hidden rounded border border-line"
      style={{ backgroundColor: color }}
    >
      {finish.kind !== "plain" ? (
        <span
          className={`absolute -inset-1/2 block bg-center ${finish.kind === "tile-dark-grout" ? "mix-blend-multiply" : "mix-blend-overlay"}`}
          style={{
            backgroundImage: `url(/finishes/${finish.kind}-swatch.png)`,
            backgroundSize: `${size(finish.widthM * columns)}px ${size(finish.heightM * rows)}px`,
            transform: `rotate(${finish.rotationDeg}deg)`,
          }}
        />
      ) : null}
    </span>
  );
}

export function SurfaceAppearanceStatus() {
  const saveState = useHouseStore((state) => state.saveState);
  const saveError = useHouseStore((state) => state.saveError);
  const status = saveState === "local"
    ? "Surface changes are kept for this session. A connection and an imported model are required to save them."
    : saveState === "error" ? saveError : saveState === "saving" ? "Saving surface changes…" : null;
  return status ? (
    <p role="status" className={saveState === "error" ? "text-xs text-overdue" : "text-xs text-ink-3"}>
      {status}
    </p>
  ) : null;
}

export function SurfaceFinishControl({ surface, index, color }: {
  surface: Surface;
  index: ManifestIndex;
  color: string;
}) {
  const explicit = useHouseStore((state) => state.finishes[surface.id]);
  const setFinish = useHouseStore((state) => state.setFinish);
  const clearFinish = useHouseStore((state) => state.clearFinish);
  const enhancedRendering = useHouseStore((state) => state.enhancedRendering);
  const automatic = automaticFinish(surface, index);
  const finish = explicit ?? automatic;
  const selectId = useId();
  return (
    <section className="flex flex-col gap-2">
      <label htmlFor={selectId} className="text-xs font-medium text-ink">Finish</label>
      <div className="flex items-center gap-2">
        <FinishSwatch finish={finish} color={color} />
        <select
          id={selectId}
          value={explicit?.kind ?? ""}
          className="min-h-9 min-w-0 flex-1 rounded-md border border-line bg-surface px-2 text-sm text-ink"
          onChange={(event) => {
            const choice = FINISH_KINDS.find((kind) => kind === event.currentTarget.value);
            if (choice) setFinish(surface.id, defaultFinish(choice));
            else clearFinish(surface.id);
          }}
        >
          <option value="">Automatic · {FINISH_LABELS[automatic.kind]}</option>
          {FINISH_KINDS.map((kind) => <option key={kind} value={kind}>{FINISH_LABELS[kind]}</option>)}
        </select>
      </div>
      {enhancedRendering ? null : (
        <p className="text-xs text-ink-3">To see finishes in 3D, turn on Enhanced rendering under Advanced in the view controls.</p>
      )}
      {finish.kind !== "plain" ? (
        <fieldset className="grid grid-cols-2 gap-2">
          <legend className="mb-1 text-xs text-ink-2">Pattern size and direction</legend>
          <FinishNumber
            key={`${surface.id}:${finish.kind}:width:${finish.widthM}`}
            label="Width (m)"
            value={finish.widthM}
            min={FINISH_SCALE_MIN_M}
            max={FINISH_SCALE_MAX_M}
            onCommit={(widthM) => setFinish(surface.id, { ...finish, widthM })}
          />
          <FinishNumber
            key={`${surface.id}:${finish.kind}:height:${finish.heightM}`}
            label="Height (m)"
            value={finish.heightM}
            min={FINISH_SCALE_MIN_M}
            max={FINISH_SCALE_MAX_M}
            onCommit={(heightM) => setFinish(surface.id, { ...finish, heightM })}
          />
          <FinishNumber
            key={`${surface.id}:${finish.kind}:rotation:${finish.rotationDeg}`}
            label="Rotation (°)"
            value={finish.rotationDeg}
            min={-360}
            max={360}
            onCommit={(rotationDeg) => setFinish(surface.id, { ...finish, rotationDeg })}
          />
        </fieldset>
      ) : null}
    </section>
  );
}

function FinishNumber({ label, value, min, max, onCommit }: {
  label: string;
  value: number;
  min: number;
  max: number;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  return (
    <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-2">
      {label}
      <input
        type="number"
        min={min}
        max={max}
        step="any"
        value={draft}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={(event) => {
          const number = event.currentTarget.valueAsNumber;
          if (!Number.isFinite(number) || number < min || number > max) {
            setDraft(String(value));
            return;
          }
          if (number !== value) onCommit(number);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") setDraft(String(value));
        }}
        className="min-h-9 w-full rounded-md border border-line bg-surface px-2 text-sm text-ink"
      />
    </label>
  );
}
