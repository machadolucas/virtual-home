"use client";
import Link from "next/link";
import type { Route } from "next";
import { useSyncExternalStore } from "react";
import { ArrowRight, ChevronDown } from "lucide-react";
import { Button } from "@/ui";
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

const steps: { title: string; description: string; links: { href: Route; label: string }[] }[] = [
  { title: "House & belongings", description: "Equipment and trees belong to places in your house.", links: [{ href: "/house", label: "House view" }, { href: "/equipment", label: "Equipment" }, { href: "/house?scope=trees", label: "Trees" }] },
  { title: "Plans → tasks", description: "Plans create tasks. Projects collect related work.", links: [{ href: "/plans", label: "Maintenance plans" }, { href: "/today#work-queue", label: "Tasks" }, { href: "/projects", label: "Projects" }] },
  { title: "Prepare & do", description: "Tasks use instructions, supplies and professional help.", links: [{ href: "/procedures", label: "Instructions" }, { href: "/supplies", label: "Supplies" }, { href: "/supplies/shopping", label: "Shopping" }, { href: "/providers", label: "Professionals" }] },
  { title: "Work → records", description: "Completions preserve history; documents support your records.", links: [{ href: "/history", label: "Completed work" }, { href: "/documents", label: "Documents" }] },
];

export function Relationships() {
  const open = useSyncExternalStore(subscribe, guideIsOpen, () => false);
  return (
    <section aria-labelledby="home-records-guide-title" className="space-y-2 border-t border-line pt-3">
      <h2 id="home-records-guide-title">
        <Button
          variant="ghost"
          size="lg"
          aria-expanded={open}
          aria-controls="home-relationships"
          aria-describedby="home-records-guide-help"
          onClick={() => setGuideOpen(!open)}
          iconTrailing={<ChevronDown aria-hidden="true" className={open ? "size-4 rotate-180" : "size-4"} />}
        >
          Home records guide
        </Button>
      </h2>
      <p id="home-records-guide-help" className="px-4 text-sm text-ink-3">
        Find equipment, maintenance plans, supplies and documents.
      </p>
      <div id="home-relationships" hidden={!open}>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {steps.map((step, index) => (
            <div key={step.title} className="relative rounded-lg border border-line bg-surface p-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">{step.title}</h3>
                {index < steps.length - 1 && <ArrowRight aria-hidden="true" className="size-4 shrink-0 text-ink-3" />}
              </div>
              <p className="mt-1 text-xs text-ink-3">{step.description}</p>
              <div className="mt-2 flex flex-col">
                {step.links.map(link => (
                  <Link key={link.href} href={link.href} className="py-1.5 text-sm text-accent-text underline-offset-2 hover:underline">
                    {link.label}
                  </Link>
                ))}
              </div>
            </div>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap gap-x-5 text-xs text-ink-3">
          <Link href="/notifications" className="py-2">Notifications</Link>
          <Link href="/search" className="py-2">Search everything</Link>
          <Link href="/settings" className="py-2">Settings</Link>
        </div>
      </div>
    </section>
  );
}
