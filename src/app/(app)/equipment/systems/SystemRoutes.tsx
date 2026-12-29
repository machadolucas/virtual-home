import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAction } from "@/features/settings/actionClient";
import { MEDIUM_LABELS, systemOfMedium } from "@/features/projects/infraMedium";
import { ROUTE_SYSTEM_LABEL } from "@/house/model/propertyTree";
import type { RouteSystem } from "@/house/model/types";
import { changeSystemRoutes } from "@/server/actions/assets/systemRoutes";
import type { SystemRoute } from "@/server/queries/assets/systemRoutes";
import type { SystemRow } from "@/server/queries/assets/systems";
import { Button, Dialog, SegmentedControl, Select } from "@/ui";
import { SystemPicker } from "./SystemPicker";

type Target = Pick<SystemRow, "id" | "name" | "kind" | "status" | "updatedAtMs">;
type Draft = { system: Target; choices: SystemRoute[]; operation: "link" | "unlink" };
type Stage = "installed" | "planned" | "all";

function routeDetails(route: SystemRoute) {
  const state = route.lifecycle === "removed" ? "Removed" : route.lifecycle === "planned" ? "Planned" : "Installed";
  return [
    MEDIUM_LABELS[route.medium], route.nominalSize, state,
    !route.available && route.lifecycle !== "removed" && "Needs review",
    route.certainty === "unknown" ? "Path unknown" : `Path ${route.certainty}`,
    route.isEstimated && route.certainty !== "inferred" && "Estimated",
    route.lengthM !== null && `${route.lengthM.toFixed(1)} m drawn`,
    route.places.join(" → "), route.endpoints.join(" / "),
  ].filter(Boolean).join(" · ");
}

function quantity(count: number) {
  return `${count} ${count === 1 ? "route" : "routes"}`;
}

/** Narrow the initial view for a familiar kind. No match is automatically selected. */
function initialType(kind: Target["kind"], types: RouteSystem[]) {
  const value = kind === "networking" ? "network" : kind === "wastewater" ? "drainage" : kind;
  return types.find(type => type === value && type !== "other") ?? "all";
}

function RouteDialog({ draft: { system, choices, operation }, onClose, opener }: {
  draft: Draft;
  onClose: () => void;
  opener: React.RefObject<HTMLElement | null>;
}) {
  const router = useRouter();
  const link = operation === "link";
  const verb = link ? "Link" : "Unlink";
  const types = [...new Set(choices.map(route => systemOfMedium(route.medium)))];
  const [type, setType] = useState<RouteSystem | "all">(() => link ? initialType(system.kind, types) : "all");
  const typed = choices.filter(route => type === "all" || systemOfMedium(route.medium) === type);
  const installed = typed.filter(route => route.lifecycle === "installed").length;
  const [stage, setStage] = useState<Stage>(() => link ? installed ? "installed" : "planned" : "all");
  const [selected, setSelected] = useState<string[]>([]);
  const ids = new Set(selected);
  const reviewed = choices.filter(route => ids.has(route.id));
  const planned = reviewed.filter(route => route.lifecycle === "planned").length;
  const call = useAction(changeSystemRoutes, {
    messages: {
      system_changed: "This system changed. Close and refresh to review it again.",
      system_routes_changed: "The route selection changed. Nothing was updated. Close and refresh to review the latest routes.",
    },
    showErrorToast: false,
    onSuccess: () => { onClose(); router.refresh(); },
  });

  function cancel() {
    if (call.pending) return;
    if (call.unconfirmed && !window.confirm("The save may have succeeded. Close without confirming it?")) return;
    onClose();
  }

  return (
    <Dialog open size="lg" returnFocusRef={opener} onOpenChange={open => { if (!open) cancel(); }}
      title={<span className="line-clamp-2 [overflow-wrap:anywhere]">{verb} routes {link ? "to" : "from"} {system.name}</span>}
      description={link ? "Only unassigned routes are shown." :
        "Drawings, photos and route history stay in House."}
      footer={<>
        {call.error && <p role="alert" className="w-full text-sm text-overdue">{call.error}</p>}
        {planned > 0 && <span className="mr-auto text-xs text-ink-2">{planned} planned</span>}
        <Button className="min-h-11 sm:min-h-9" variant="ghost" disabled={call.pending} onClick={cancel}>Cancel</Button>
        <Button className="min-h-11 sm:min-h-9" variant="primary" loading={call.pending} disabled={!selected.length}
          onClick={() => call.run({
            systemId: system.id,
            expectedSystemUpdatedAtMs: system.updatedAtMs,
            operation,
            routes: reviewed.map(({ id, modelRevisionId, updatedAtMs }) => ({ id, modelRevisionId, updatedAtMs })),
            idempotencyKey: call.idempotencyKey,
          })}>
          {call.unconfirmed ? "Confirm save" : `${verb} ${selected.length ? quantity(selected.length) : "routes"}`}
        </Button>
      </>}
    >
      <div inert={call.pending || call.unconfirmed}>
        <SystemPicker label="Find routes" placeholder="Name, medium, room or endpoint" limit={200}
          options={choices.map(route => ({ value: route.id, label: route.name, hint: routeDetails(route) }))}
          selected={selected} onChange={next => { call.reset(); setSelected(next); }}
          scope={{
            ids: new Set(typed.filter(route => stage === "all" || route.lifecycle === stage).map(route => route.id)),
            controls: <div className="flex flex-wrap gap-2">
              {types.length > 1 && <Select ariaLabel="Route type" className="min-w-36 flex-1" value={type}
                options={[{ value: "all", label: "All types" }, ...types.map(value => ({ value, label: ROUTE_SYSTEM_LABEL[value] }))]}
                onValueChange={value => {
                  setType(value as RouteSystem | "all");
                  if (link) {
                    const hasInstalled = choices.some(route => route.lifecycle === "installed" &&
                      (value === "all" || systemOfMedium(route.medium) === value));
                    setStage(hasInstalled ? "installed" : "planned");
                  }
                }} />}
              {link && <SegmentedControl<Stage> ariaLabel="Route status" value={stage} onValueChange={setStage}
                className="[&_button]:min-h-11 sm:[&_button]:min-h-9"
                items={[
                  { value: "installed", label: `Installed (${installed})`, disabled: !installed },
                  { value: "planned", label: `Planned (${typed.length - installed})`, disabled: installed === typed.length },
                ]} />}
            </div>,
          }}
        />
      </div>
    </Dialog>
  );
}

export function SystemRoutes({ system, linked, available }: {
  system: Target;
  linked: SystemRoute[];
  available: SystemRoute[];
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const canLink = system.status === "active" && available.length > 0;
  if (!linked.length && !canLink && !draft) return null;
  const installed = linked.filter(route => route.available && route.lifecycle === "installed").length;
  const planned = linked.filter(route => route.available && route.lifecycle === "planned").length;
  const historical = linked.length - installed - planned;
  const counts = [installed && `${installed} installed`, planned && `${planned} planned`,
    historical && `${historical} removed or needing review`].filter(Boolean).join(" · ");

  return (
    <section aria-label="System routes" className="border-b border-line py-2 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h3 aria-live="polite" aria-atomic="true" className="font-medium">Routes ({linked.length})</h3>
        <div className="flex flex-wrap gap-2">
          {canLink && <Button size="sm" className="min-h-11 sm:min-h-9" onClick={event => {
            opener.current = event.currentTarget;
            setDraft({ operation: "link", system, choices: available });
          }}>Link routes</Button>}
          {linked.length > 0 && <Button variant="ghost" size="sm" className="min-h-11 sm:min-h-9" onClick={event => {
            opener.current = event.currentTarget;
            setDraft({ operation: "unlink", system, choices: linked });
          }}>Unlink routes</Button>}
        </div>
      </div>
      {linked.length > 0 && <details>
        <summary className="cursor-pointer py-2 text-accent-text">{counts}</summary>
        <ul className="grid gap-x-4 sm:grid-cols-2">
          {linked.map(route => <li className="min-w-0 py-2" key={route.id}>
            <span className="font-medium">{route.name}</span>
            <span className="block text-xs leading-5 text-ink-2">{routeDetails(route)}</span>
          </li>)}
        </ul>
      </details>}
      {draft && <RouteDialog draft={draft} opener={opener} onClose={() => setDraft(null)} />}
    </section>
  );
}
