import { redirect } from "next/navigation";
import Link from "next/link";
import { equipmentAtLocationHref, installedMapMatches, locationRecordLinks } from "@/server/queries/houseLocations";
import { legacyEquipmentHouseHref } from "@/server/queries/equipmentHouse";
import { systemRoutesInTransaction } from "@/server/queries/assets/systemRoutes";
import { decodeSelection, houseRouteHref } from "@/house/store/urlSync";
import { readTx } from "@/db/client";
import type { Metadata, Route } from "next";
import { HouseWorkspace } from "@/house";
import { requireSessionPage } from "@/server/auth/session";
import { pageContext, readHouseBackground } from "@/server/queries/settings/household";
import { getCurrentPackage } from "@/server/house-model/package";
import { readDaylightHaEntities } from "@/server/queries/ha/daylight";
import { readVentilationFeedback } from "@/server/ha/ventilationFeedback";
import { PageScroll, Workspace } from "@/ui/shell";
import { EmptyState, buttonClasses } from "@/ui";

export const metadata: Metadata = { title: "House" };

/**
 * The 3D workspace's page. A server component: it establishes the session (AGENTS.md rule 2) and
 * resolves which package is installed, then hands the client shell just the `modelId`. Every byte
 * of the package itself travels through the authenticated `/api/house-model/...` handlers — never
 * from `public/`, and never inlined into the HTML.
 *
 * `Workspace` fills the shell's non-scrolling `<main>` exactly, so the canvas owns the viewport
 * and the page itself never scrolls.
 *
 * The 3D background travels with the `modelId` for one reason: it decides the very first pixel the
 * canvas host paints, and a default painted for one frame before the stored value arrives is a
 * visible flash on every navigation to this page.
 */
export default async function HousePage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireSessionPage("/house");
  const { db } = pageContext();
  const params = await searchParams;
  const first = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;
  const sel = first(params.sel);
  const place = first(params.location);
  const legacyRoute = !sel && !place ? first(params.route) : undefined;
  const route = sel?.startsWith("route:") ? sel.slice("route:".length) : legacyRoute;
  const pkg = await getCurrentPackage().catch(() => null);
  if ((sel || place || route !== undefined) && pkg && !installedMapMatches(db, pkg)) {
    return <PageScroll>
      <EmptyState title="This position is waiting for the current model"
        description="The installed model and the recorded positions belong to different revisions. You can still browse the house and its equipment."
        actions={<><Link href="/house" className={buttonClasses({ variant: "primary" })}>Open House overview</Link>
          <Link href="/equipment" className={buttonClasses({ variant: "secondary" })}>Browse equipment</Link></>} />
    </PageScroll>;
  }
  // The route catalogue includes prior revisions for historical views. Incoming record
  // links can only focus verified geometry for the currently installed package.
  if (pkg && route !== undefined &&
      (!decodeSelection(`route:${route}`) || Array.isArray(params.sel) ||
       (legacyRoute !== undefined && Array.isArray(params.route)) ||
       !readTx(db, tx => systemRoutesInTransaction(tx, [route]).some(row => row.available)))) {
    return <PageScroll>
      <EmptyState title="This route is unavailable on the current map"
        description="It may have been removed or need review after a model change."
        actions={<><Link href="/house" className={buttonClasses({ variant: "primary" })}>Open House overview</Link>
          <Link href="/equipment/systems" className={buttonClasses({ variant: "secondary" })}>Browse systems</Link></>} />
    </PageScroll>;
  }
  const destination = legacyRoute ? houseRouteHref(legacyRoute)
    : sel?.startsWith("asset:") ? legacyEquipmentHouseHref(db, sel)
    : !sel && place ? locationRecordLinks(db, [place]).get(place)?.href ?? equipmentAtLocationHref(place) : null;
  if (destination) {
    if (!destination.startsWith("/house")) redirect(destination as Route);
    const query = new URLSearchParams(destination.split("?")[1]);
    for (const [key, values] of Object.entries(params)) {
      if (key === "sel" || key === "location" || key === "route" || values === undefined) continue;
      for (const value of Array.isArray(values) ? values : [values]) query.append(key, value);
    }
    redirect(query.size ? `/house?${query}` : "/house");
  }

  // A missing or unreadable package is a setup state the client renders, not an error page.
  const background = readHouseBackground(db);
  const daylightHaEntities = readDaylightHaEntities(db);
  const ventilationFeedback = readVentilationFeedback(db);

  return (
    <Workspace>
      <HouseWorkspace
        userId={session.user.id}
        modelId={pkg?.modelId ?? null}
        background={background}
        daylightHaEntities={daylightHaEntities}
        ventilationFeedback={ventilationFeedback}
      />
    </Workspace>
  );
}
