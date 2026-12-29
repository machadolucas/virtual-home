"use client";
import Link from "next/link";
import type { Route } from "next";
import { Fragment, useState, useSyncExternalStore } from "react";
import {
  ArrowRight, BookOpen, CalendarCheck, ChevronDown, ClipboardList, ContactRound,
  FileText, FolderKanban, House, Network, Package, Plug, ScrollText, ShoppingCart,
  Trees, Wrench, type LucideIcon,
} from "lucide-react";
import type { HomeEquipmentExample, HomeMembership } from "@/server/queries/maintenance/homeConnections";
import type { HomeSystemExample } from "@/server/queries/assets/houseGroups";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { equipmentImportHref } from "../equipment/new/links";

const key = "vh-home-map-collapsed";
const localChange = "vh-home-map";
let unsavedOpen: boolean | null = null;

function subscribe(change: () => void) {
  function storageChanged(event: StorageEvent) {
    if (event.key !== key && event.key !== null) return;
    unsavedOpen = null;
    change();
  }
  window.addEventListener("storage", storageChanged);
  window.addEventListener(localChange, change);
  return () => {
    window.removeEventListener("storage", storageChanged);
    window.removeEventListener(localChange, change);
  };
}

function guideIsOpen(): boolean {
  if (unsavedOpen !== null) return unsavedOpen;
  try {
    return window.localStorage.getItem(key) === "0";
  } catch {
    return false;
  }
}

function setGuideOpen(open: boolean) {
  try {
    window.localStorage.setItem(key, open ? "0" : "1");
    unsavedOpen = null;
  } catch {
    // The control still works for this tab if its preference cannot be persisted.
    unsavedOpen = open;
  }
  window.dispatchEvent(new Event(localChange));
}

interface Connection {
  title: string;
  detail: string;
  icon: LucideIcon;
  href: Route;
  scroll?: boolean;
}

interface Step {
  title: string;
  icon: LucideIcon;
  description: string;
  example: string;
  links: Connection[];
  action: { label: string; href: Route };
}

const documents: Connection = { title: "Documents", detail: "Manuals and photos", href: "/documents", icon: FileText };
const supplies: Connection = { title: "Supplies", detail: "Parts that fit", href: "/supplies", icon: Package };
const procedures: Connection = { title: "Procedures", detail: "Steps to follow", href: "/procedures", icon: BookOpen };
const equipment: Connection = { title: "Equipment", detail: "The unit to service", href: "/equipment", icon: Wrench };
const providers: Connection = { title: "Providers", detail: "Who did the work", href: "/providers", icon: ContactRound };

const steps: Step[] = [
  {
    title: "Equipment", icon: Wrench,
    description: "Add a unit once to keep its manual, parts and service history together.",
    example: "Save a ventilation unit so you can find the right filter next time.",
    links: [
      documents, supplies,
      { title: "Systems", detail: "Schedule care for a group", href: "/equipment/systems", icon: Network },
      { title: "Home Assistant", detail: "Import or link devices", href: equipmentImportHref(), icon: Plug },
    ],
    action: { label: "Add equipment", href: "/equipment/new" },
  },
  {
    title: "Plans", icon: ClipboardList,
    description: "Choose what needs care and how often. A plan puts the next task on Today.",
    example: "Schedule a filter change every six months.",
    links: [
      equipment,
      { title: "House", detail: "A room or area", href: "/house", icon: House },
      { title: "Trees", detail: "Outdoor care", href: "/house?scope=trees", icon: Trees },
      procedures,
    ],
    action: { label: "Maintenance plans", href: "/plans" },
  },
  {
    title: "Tasks", icon: CalendarCheck,
    description: "Do the work once or follow a plan. Record what you used when you finish.",
    example: "Check the filter size, follow the steps and record the replacement.",
    links: [
      procedures, { ...supplies, detail: "What you need" },
      { title: "Shopping", detail: "What to buy", href: "/supplies/shopping", icon: ShoppingCart },
      { ...providers, detail: "Book a professional" },
    ],
    action: { label: "View tasks", href: "#work-queue" },
  },
  {
    title: "History", icon: ScrollText,
    description: "Finished work stays with the unit. Check when it was serviced and who did it.",
    example: "Look up the last filter change before buying another filter.",
    links: [
      { ...equipment, detail: "Service history" }, { ...documents, detail: "Photos and invoices" },
      providers, { title: "Projects", detail: "Related work and costs", href: "/projects", icon: FolderKanban },
    ],
    action: { label: "Completed work", href: "/history" },
  },
];

const groupUnits: Record<string, string> = {
  lights: "lights", sensors: "sensors", controls: "controls", network: "network devices",
  water: "water fixtures", heat: "heating units", ventilation: "ventilation units",
};

function relatedLink(link: Connection, group: HomeSystemExample | null): Connection {
  if (!group || link.href !== "/equipment/systems") return link;
  const units = `${group.count} ${groupUnits[group.value] ?? "units"}`;
  return {
    ...link, href: `/equipment/systems#house-group-${group.value}` as Route, scroll: false,
    detail: group.count > SYSTEM_MEMBER_LIMIT ? `Choose from ${units}` : `Group ${units} for shared care`,
  };
}

function exampleLink(step: Step, unit: HomeEquipmentExample) {
  const id = encodeURIComponent(unit.id);
  if (step.title === "Equipment") {
    return unit.source === "manual"
      ? { label: "See the manual for", href: `/equipment/${id}?tab=documents` } as const
      : { label: "See connections for", href: `/equipment/${id}?tab=connections` } as const;
  }
  if (step.title === "Plans") {
    return unit.hasSchedule
      ? { label: "Review maintenance for", href: `/equipment/${id}?tab=maintenance` } as const
      : { label: "Schedule maintenance for", href: `/plans/new?equipment=${id}` } as const;
  }
  return null;
}

function SavedSystem({ unit, membership }: { unit: HomeEquipmentExample; membership: HomeMembership }) {
  const style = "inline-flex min-h-11 min-w-0 items-center gap-2 py-2 text-accent-text hover:underline";
  if (membership.kind === "multiple") {
    const label = `${membership.count} active systems`;
    // The HA example already opens Connections. Don't repeat its destination.
    return unit.source === "connections"
      ? <span className="text-xs text-ink-2">In {label}</span>
      : <Link prefetch={false} href={`/equipment/${encodeURIComponent(unit.id)}?tab=connections`} className={style}>
          <Network aria-hidden="true" className="size-4 shrink-0" />View {label}
        </Link>;
  }
  const { id, name, otherCount } = membership;
  return <Link prefetch={false} href={`/equipment/systems?system=${encodeURIComponent(id)}`} className={style}>
    <Network aria-hidden="true" className="size-4 shrink-0" />
    <span className="wrap-anywhere">Open system · {name}
      <span className="text-ink-2">{otherCount
        ? ` · ${otherCount} other ${otherCount === 1 ? "unit" : "units"}`
        : " · Plan care"}</span>
    </span>
  </Link>;
}

function StepAction({ action }: { action: Step["action"] }) {
  const className = "inline-flex min-h-11 items-center gap-1 font-medium text-accent-text hover:underline";
  const content = <>{action.label}<ArrowRight aria-hidden="true" className="size-4" /></>;
  // Native fragment navigation preserves the queue filters and focuses its heading.
  return action.href === "#work-queue"
    ? <a href="#work-queue" className={className}>{content}</a>
    : <Link href={action.href} prefetch={false} className={className}>{content}</Link>;
}

export function Relationships({ example, group, membership }: {
  example: HomeEquipmentExample | null;
  group: HomeSystemExample | null;
  membership: HomeMembership | null;
}) {
  const open = useSyncExternalStore(subscribe, guideIsOpen, () => false);
  const [selected, select] = useState(0);
  const step = steps[selected]!;
  const links = step.links.map(link => relatedLink(link, group));
  const next = example && exampleLink(step, example);
  return (
    <section aria-labelledby="home-records-guide-title" className="@container rounded-xl border border-line bg-surface">
      <div className="flex flex-col px-2 @2xl:flex-row @2xl:items-center @2xl:gap-6 @2xl:px-4">
        <h2 id="home-records-guide-title">
          <button type="button" className="flex min-h-11 w-full items-center justify-between gap-2 px-1 text-sm font-semibold text-ink hover:text-accent-text"
            aria-expanded={open} aria-controls="home-relationships" onClick={() => setGuideOpen(!open)}>
            How records connect
            <ChevronDown aria-hidden="true" className={open ? "size-4 rotate-180" : "size-4"} />
          </button>
        </h2>
        <div className="flex flex-1 items-center justify-between gap-0.5 pb-1 @2xl:py-1">
          {steps.map(({ title, icon: Icon }, index) => (
            <Fragment key={title}>
              {index > 0 && <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-ink-3 @md:size-4" />}
              <button type="button" aria-pressed={open && selected === index} aria-controls="home-relationships"
                className="flex min-h-11 flex-1 flex-col items-center justify-center gap-1 rounded-lg px-0.5 text-xs font-medium text-ink-2 hover:bg-surface-2 aria-pressed:bg-accent-soft aria-pressed:text-accent-text @md:flex-row @md:gap-2 @md:px-2 @md:text-sm"
                onClick={() => {
                  select(index);
                  setGuideOpen(!open || selected !== index);
                }}>
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                {title}
              </button>
            </Fragment>
          ))}
        </div>
      </div>
      <div id="home-relationships" hidden={!open} className="border-t border-line p-3 @md:p-4">
        <p aria-live="polite" aria-atomic="true" className="text-center text-sm font-medium">
          <span className="sr-only">{step.title}. </span>{step.description}
        </p>
        <div className="mx-auto mt-1 hidden h-3 w-px bg-line-strong @xl:block" aria-hidden="true" />
        <div className="mx-auto hidden h-px w-3/4 bg-line-strong @xl:block" aria-hidden="true" />
        <div className="mt-2 grid grid-cols-2 gap-2 @xl:mt-0 @xl:grid-cols-4 @xl:gap-0">
          {links.map(({ title, detail, href, scroll, icon: Icon }) => (
            <div key={href} className="flex flex-col @xl:px-1">
              <div aria-hidden="true" className="mx-auto hidden h-3 w-px bg-line-strong @xl:block" />
              <Link href={href} scroll={scroll} prefetch={false}
                className="flex flex-1 items-center gap-2 rounded-lg border border-line bg-paper p-2 text-xs hover:border-accent @xl:px-3">
                <Icon aria-hidden="true" className="size-4 shrink-0 text-accent-text" />
                <span className="min-w-0 wrap-anywhere"><span className="block font-medium text-accent-text @md:text-sm">{title}</span>
                  <span className="block text-ink-3">{detail}</span></span>
              </Link>
            </div>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 text-sm text-ink-2">
          {next && example ? (
            <div className="flex min-w-0 flex-wrap items-center gap-x-3">
              <Link prefetch={false} href={next.href}
                className="inline-flex min-h-11 min-w-0 items-center gap-2 py-2 text-accent-text hover:underline">
                <span className="wrap-anywhere">{next.label} {example.label}</span>
                <ArrowRight aria-hidden="true" className="size-4 shrink-0" />
              </Link>
              {selected === 0 && membership && <SavedSystem unit={example} membership={membership} />}
            </div>
          ) : <p className="py-2"><span className="font-medium">Example</span> · {step.example}</p>}
          <div className="flex flex-wrap gap-x-4">
            {selected === 0 && group && (
              <Link href="/equipment/systems" prefetch={false} className="inline-flex min-h-11 items-center text-accent-text hover:underline">All systems</Link>
            )}
            {selected === 0 && (
              <Link href="/equipment" prefetch={false} className="inline-flex min-h-11 items-center text-accent-text hover:underline">View equipment</Link>
            )}
            <StepAction action={step.action} />
          </div>
        </div>
      </div>
    </section>
  );
}
