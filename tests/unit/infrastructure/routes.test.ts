/**
 * `GET/PUT /api/house-model/[modelId]/routes` and `DELETE .../routes/[routeId]`.
 *
 * The handlers are called directly with a mocked session, against a real migrated database and the
 * real synthetic fixture package. What is being asserted is the persistence contract, not the
 * plumbing: points survive with their per-segment floor/room, confidence is stored as stated, a
 * presentation coordinate is refused, a missing revision is a 409 the client can fall back on, and
 * a delete is soft.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { SESSION_USER_ID } = vi.hoisted(() => ({
  SESSION_USER_ID: "01900000-0000-7000-8000-000000000001",
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/server/auth/session", () => ({
  requireSession: async () => ({ user: { id: SESSION_USER_ID } }),
  requireFreshSession: vi.fn(async () => ({ user: { id: SESSION_USER_ID } })),
  getSession: async () => ({ user: { id: SESSION_USER_ID } }),
  UnauthorizedError: class UnauthorizedError extends Error {
    readonly status = 401 as const;
  },
}));

import { eq } from "drizzle-orm";
import { GET as poll } from "@/app/api/house-model/workspace/route";
import { GET as infrastructure } from "@/app/api/house-model/[modelId]/infrastructure/route";
import { PUT as saveEndpoint } from "@/app/api/house-model/[modelId]/endpoints/route";
import { getCurrentPackage } from "@/server/house-model/package";
import { readProject } from "@/server/queries/infrastructure/projects";
import { searchLinkCandidates } from "@/server/queries/infrastructure/linkSearch";
import { infrastructureSnapshot } from "@/server/queries/infrastructure/snapshot";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import { householdSetting, infraRoute, infraRoutePoint, modelNode, modelRevision, projectLink, system } from "@/db/schema";
import { requireFreshSession, UnauthorizedError } from "@/server/auth/session";
import { changeSystemRoutes } from "@/server/actions/assets/systemRoutes";
import { GET, PUT } from "@/app/api/house-model/[modelId]/routes/route";
import { DELETE } from "@/app/api/house-model/[modelId]/routes/[routeId]/route";
import type { RouteDto } from "@/features/projects/wire";
import { routeWrite } from "@/house/store/dataApi";
import {
  bodyOf,
  ctx,
  jsonRequest,
  seedAsset,
  seedProject,
  setupHarness,
  teardownHarness,
  type Harness,
} from "./harness";

let h: Harness;

beforeEach(async () => {
  h = await setupHarness();
});

afterEach(() => {
  teardownHarness(h);
});

/** A valid two-point run inside the fixture's lower floor. */
function routeBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fingerprint: h.fingerprint,
    viewMode: "normal",
    route: {
      name: "Kitchen cold water",
      system: "water",
      certainty: "observed",
      lifecycle: "installed",
      installedOn: "2018-04-01",
      points: [
        { position: [1, 0.4, 1], floorId: "f-lower", roomId: "r-l-a" },
        { position: [3, 0.4, 1], floorId: "f-lower", roomId: "r-l-b" },
      ],
      ...over,
    },
  };
}

const put = (body: unknown) =>
  PUT(jsonRequest(`/api/house-model/${h.modelId}/routes`, "PUT", body), ctx({ modelId: h.modelId }));

const list = () =>
  GET(jsonRequest(`/api/house-model/${h.modelId}/routes`, "GET"), ctx({ modelId: h.modelId }));

function seedSystem(status: "active" | "decommissioned" = "active"): string {
  const id = newId();
  writeTx(h.handle.db, tx => {
    // The basic geometry harness has a package and a revision. The Systems picker also
    // checks the household pointer and the imported nodes for every referenced place.
    tx.update(householdSetting).set({ currentModelId: h.modelId, currentModelRevisionId: h.revisionId })
      .where(eq(householdSetting.id, "household")).run();
    const revisionId = h.revisionId;
    tx.insert(modelNode).values([
      { id: newId(), revisionId, kind: "floor", nodeId: "f-lower", name: "Lower" },
      { id: newId(), revisionId, kind: "room", nodeId: "r-l-a", parentNodeId: "f-lower", name: "Kitchen" },
      { id: newId(), revisionId, kind: "room", nodeId: "r-l-b", parentNodeId: "f-lower", name: "Hall" },
    ]).onConflictDoNothing().run();
    tx.insert(system).values({
      id, name: "Kitchen supply", kind: "water", status, createdAtMs: 1, updatedAtMs: 1,
    }).run();
  });
  return id;
}

describe("native infrastructure", () => {
  it("binds the active runs and endpoint catalog to a session, detects corrections and excludes household notes", async () => {
    const read = async () => {
      const result = await infrastructure(jsonRequest("/infrastructure", "GET"), ctx({ modelId: h.modelId }));
      expect(result.headers.get("Cache-Control")).toBe("private, no-store");
      expect(result.headers.get("Vary")).toBe("Cookie");
      const data = await bodyOf<ReturnType<typeof infrastructureSnapshot>>(result);
      const workspace = await bodyOf<{ infrastructureRevision: string }>(await poll(jsonRequest("/workspace", "GET"), {}));
      expect(data.infrastructureRevision).toMatch(/^[a-f0-9]{64}$/);
      expect(data.infrastructureRevision).toBe(workspace.infrastructureRevision);
      expect(data).toMatchObject({ accountId: SESSION_USER_ID, modelId: h.modelId, fingerprint: h.fingerprint });
      return data;
    };
    const endpoint = async (name: string, id?: string) => {
      const res = await saveEndpoint(jsonRequest("/endpoints", "PUT", { fingerprint: h.fingerprint, viewMode: "normal",
        endpoint: { name, id, kind: "terminal", position: [1, 0.4, 1], notes: "private comment" },
      }), ctx({ modelId: h.modelId }));
      return (await bodyOf<{ endpoint: { id: string } }>(res)).endpoint.id;
    };
    const id = await endpoint("Fixture A");
    const flow = { flowState: "active", fromEndpointId: id, notes: "private comment" };
    const { route } = await bodyOf<{ route: RouteDto }>(await put(routeBody(flow)));
    const first = await read();
    expect(first.routes).toHaveLength(1);
    expect(first.routes[0]).toMatchObject({ id: route.id, pointIds: route.pointIds, fromEndpointId: id, endpoints: [{ kind: "free" }] });
    expect(first.endpoints[0]?.name).toBe("Fixture A");
    expect(JSON.stringify(first)).not.toContain("private comment");
    await put(routeBody({ flowState: "inactive" }));
    expect(await read()).toEqual(first);
    await endpoint("Fixture B", id);
    const renamed = await read();
    expect(renamed.infrastructureRevision).not.toBe(first.infrastructureRevision);
    expect(renamed.endpoints[0]?.name).toBe("Fixture B");
    const points = routeWrite(route).points as {id: string; position: number[]}[];
    points[0]!.position = [1.01, 0.4, 1];
    expect((await put(routeBody({ ...flow, id: route.id, points }))).status).toBe(200);
    const moved = await read();
    expect(moved.infrastructureRevision).not.toBe(renamed.infrastructureRevision);
    expect(moved.routes[0]?.pointIds).toEqual(route.pointIds);
    const pkg = (await getCurrentPackage())!;
    expect(infrastructureSnapshot(h.handle.db, pkg, "other").infrastructureRevision).not.toBe(moved.infrastructureRevision);
    expect(infrastructureSnapshot(h.handle.db, { ...pkg, fingerprint: "new" }, SESSION_USER_ID).infrastructureRevision).not.toBe(moved.infrastructureRevision);
    expect((await put(routeBody({ ...flow, id: route.id, points, flowState: "inactive" }))).status).toBe(200);
    expect((await read()).routes).toEqual([]);
  });
});

describe("Project route links", () => {
  it("locates each verified linked route by ID and retains unavailable names without map links", async () => {
    const { db } = h.handle;
    const projectId = seedProject(h.handle);
    const systemId = seedSystem();
    const create = async (values: Record<string, unknown>) => {
      const response = await put(routeBody(values));
      expect(response.status).toBe(200);
      return (await bodyOf<{ route: RouteDto }>(response)).route;
    };
    const installed = await create({ systemId });
    const planned = await create({ lifecycle: "planned", installedOn: null });
    const removed = await create({ name: "Old pipe", lifecycle: "removed" });
    const stale = await create({ name: "Changed room", systemId });
    const missing = newId();
    // A renovation assignment alone does not create a project_link.
    await create({ projectId });
    expect(readProject(db, projectId)?.routeIds).toEqual([]);

    writeTx(db, tx => {
      tx.insert(projectLink).values([installed.id, planned.id, removed.id, stale.id, missing].map(entityId => ({
        id: newId(), projectId, entityKind: "infra_route" as const, entityId,
      }))).run();
      tx.update(infraRoutePoint).set({ needsReconciliation: true })
        .where(eq(infraRoutePoint.routeId, stale.id)).run();
    });

    const detail = readProject(db, projectId)!;
    expect([...detail.routeIds].sort()).toEqual([installed.id, planned.id].sort());
    const links = new Map(detail.links.map(link => [link.entityId, link]));
    expect(links.get(installed.id)?.routeHint).toContain("Installed · Cold water");
    expect(links.get(planned.id)?.routeHint).toContain("Planned · Cold water");
    const matches = (query: string) => searchLinkCandidates(db, "infra_route", query).candidates;
    expect(matches("hall PLANNED cold")).toEqual([{
      id: planned.id, label: planned.name, hint: links.get(planned.id)?.routeHint,
    }]);
    expect(matches("old removed")).toMatchObject([{
      id: removed.id, label: removed.name, hint: expect.stringContaining("Unavailable on this map"),
    }]);
    expect(matches("changed hall")).toEqual([]);
    expect(matches("changed")).toMatchObject([{
      id: stale.id, label: stale.name, hint: expect.stringContaining("Unavailable on this map"),
    }]);
    for (const route of [installed, planned]) {
      expect(links.get(route.id)).toMatchObject({
        label: "Kitchen cold water", href: `/house?sel=route%3A${route.id}`,
      });
    }
    expect(links.get(removed.id)).toMatchObject({ label: removed.name, href: null });
    expect(links.get(stale.id)).toMatchObject({ label: stale.name, href: null });
    expect(links.get(missing)).toMatchObject({ label: null, href: null });

    writeTx(db, tx => tx.update(householdSetting).set({ currentModelRevisionId: null })
      .where(eq(householdSetting.id, "household")).run());
    const withoutMap = readProject(db, projectId)!;
    expect(withoutMap.routeIds).toEqual([]);
    expect(withoutMap.links.every(link => link.href === null)).toBe(true);
    expect(withoutMap.links.find(link => link.entityId === planned.id)?.label).toBe(planned.name);
    expect(matches("hall")).toEqual([]);
    expect(matches("planned kitchen")).toMatchObject([{
      id: planned.id, hint: expect.stringContaining("Unavailable on this map"),
    }]);
  });
});

describe("PUT routes", () => {
  it("keeps a newer link on a House save and requires the reviewed system for a change", async () => {
    const first = seedSystem();
    const second = seedSystem();
    const { route } = await bodyOf<{ route: RouteDto }>(await put(routeBody({ systemId: first })));
    const { id } = route;
    expect(route.systemId).toBe(first);
    const edit = (values: Record<string, unknown>) => put(routeBody({ ...routeWrite(route), id, ...values }));
    expect((await edit({ systemId: first })).status).toBe(200);
    expect((await edit({ systemId: second, expectedSystemId: first })).status).toBe(200);
    const saved = await bodyOf<{ route: RouteDto }>(await edit({ name: "Updated" }));
    expect(saved.route).toMatchObject({ name: "Updated", systemId: second });

    for (const stale of [
      { systemId: null }, { systemId: first }, { systemId: null, expectedSystemId: first },
      { systemId: second, expectedSystemId: null },
    ]) {
      const res = await edit({ ...stale, name: "Stale" });
      expect(res.status).toBe(409);
      expect(await bodyOf(res)).toMatchObject({ error: "route_system_changed" });
    }
    expect(h.handle.db.select().from(infraRoute).get()).toMatchObject({ name: "Updated", systemId: second });
    expect((await edit({ systemId: null, expectedSystemId: second })).status).toBe(200);
    expect((await edit({ systemId: second })).status).toBe(409);
    expect(h.handle.db.select().from(infraRoute).get()?.systemId).toBeNull();
    expect((await edit({ systemId: first, expectedSystemId: null })).status).toBe(200);
  });

  it("rejects unavailable systems and stale or removed routes for new assignments", async () => {
    const active = seedSystem();
    const inactive = seedSystem("decommissioned");
    expect(await bodyOf(await put(routeBody({ systemId: newId() })))).toMatchObject({ error: "unknown_system" });
    expect(await bodyOf(await put(routeBody({ systemId: inactive })))).toMatchObject({ error: "inactive_system" });
    expect((await put(routeBody({ systemId: active, lifecycle: "removed" }))).status).toBe(409);
    expect((await put(routeBody({ id: newId(), systemId: active, expectedSystemId: null }))).status).toBe(409);
    const { route } = await bodyOf<{ route: RouteDto }>(await put(routeBody({ lifecycle: "removed" })));
    const assign = (id: string, systemId = active) => put(routeBody({ id, systemId, expectedSystemId: null }));
    expect((await assign(route.id)).status).toBe(409);
    const planned = await bodyOf<{ route: RouteDto }>(await put(routeBody({ lifecycle: "planned", installedOn: null })));
    expect((await assign(planned.route.id, inactive)).status).toBe(409);
    writeTx(h.handle.db, tx => tx.update(infraRoutePoint).set({ needsReconciliation: true })
      .where(eq(infraRoutePoint.routeId, planned.route.id)).run());
    expect((await assign(planned.route.id)).status).toBe(409);
    expect(h.handle.db.select().from(infraRoute).all().map(row => row.systemId)).toEqual([null, null]);
  });

  it("retains a selected outlet identity across insertion and movement, rejecting another route's point", async () => {
    const { route } = await bodyOf<{ route: RouteDto }>(await put(routeBody()));
    const points = routeWrite(route).points as {id: string; position: number[]}[];
    expect(points.map(p => p.id)).toEqual(route.pointIds);
    const newPoints = [points[0], { position: [2, .4, 1] }, { ...points[1], position: [3.1, .4, 1] }];
    const updated = await bodyOf<{ route: RouteDto }>(await put(routeBody({ id: route.id, points: newPoints })));
    expect(updated.route.pointIds?.[2]).toBe(points[1]?.id);
    expect((await put(routeBody({ points: newPoints }))).status).toBe(409);
  });

  it("persists the polyline with its per-segment floor and room, and its confidence", async () => {
    const res = await put(routeBody());
    expect(res.status).toBe(200);
    const { route, partialFields } = await bodyOf<{ route: RouteDto; partialFields: string[] }>(res);

    expect(route.points).toEqual([
      [1, 0.4, 1],
      [3, 0.4, 1],
    ]);
    expect(route.segments).toEqual([{ floorId: "f-lower", roomId: "r-l-a" }]);
    expect(route.certainty).toBe("observed");
    expect(route.lifecycle).toBe("installed");
    expect(route.installedAt).toBe("2018-04-01");
    // The workspace's derived view of the stored medium.
    expect(route.medium).toBe("cold_water");
    expect(route.system).toBe("water");
    expect(route.kind).toBe("pipe");
    // Honest about what the table cannot hold.
    expect(partialFields).toContain("kind");

    const rows = h.handle.db.select().from(infraRoute).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.modelRevisionId).toBe(h.revisionId);
    expect(rows[0]?.certainty).toBe("observed");
    expect(rows[0]?.isEstimated).toBe(true); // observed is not measured

    const points = h.handle.db
      .select()
      .from(infraRoutePoint)
      .where(eq(infraRoutePoint.routeId, route.id))
      .all();
    expect(points.map((p) => p.seq)).toEqual([0, 1]);
    expect(points[0]?.roomId).toBe("r-l-a");
    expect(points[1]?.roomId).toBe("r-l-b");
  });

  it("round-trips flow metadata and preserves it across a legacy edit", async () => {
    const flow = { flowState: "active", flowDirection: "reverse", flowBasis: "inferred" };
    const res = await put(routeBody(flow));
    expect(res.status).toBe(200);
    const { route } = await bodyOf<{ route: RouteDto }>(res);
    expect(route).toMatchObject(flow);

    const update = await put(routeBody({ id: route.id, name: "Revised name" }));
    expect(update.status).toBe(200);
    const read = await bodyOf<{ routes: RouteDto[] }>(await list());
    expect(read.routes[0]).toMatchObject({ name: "Revised name", ...flow });

    const planned = await put(routeBody({ id: route.id, lifecycle: "planned", installedOn: null }));
    expect(planned.status).toBe(200);
    expect((await bodyOf<{ route: RouteDto }>(planned)).route.flowState).toBe("unknown");
  });

  it("round-trips exterior air stream metadata, retains it on ordinary edits, and clears it on medium change", async () => {
    const intake = { system: "ventilation", medium: "supply_air", airStream: "outdoor_intake" };
    const created = await put(routeBody(intake));
    expect(created.status).toBe(200);
    const { route } = await bodyOf<{ route: RouteDto }>(created);
    expect(route).toMatchObject(intake);
    expect(routeWrite(route)).toMatchObject(intake);

    const saved = await put(routeBody({ id: route.id, system: "ventilation", name: "Renamed duct" }));
    expect(saved.status).toBe(200);
    const read = await bodyOf<{ routes: RouteDto[] }>(await list());
    expect(read.routes[0]).toMatchObject({ ...intake, name: "Renamed duct" });

    const invalid = await put(routeBody({ id: route.id, ...intake, medium: "extract_air" }));
    expect(invalid.status).toBe(400);
    expect(await bodyOf(invalid)).toMatchObject({ error: "air_stream_medium_mismatch" });

    const changed = await put(routeBody({ id: route.id, system: "ventilation", medium: "extract_air" }));
    expect(changed.status).toBe(200);
    expect((await bodyOf<{ route: RouteDto }>(changed)).route).toMatchObject({
      medium: "extract_air",
      airStream: null,
    });

    const exhaust = await put(routeBody({ id: route.id, system: "ventilation", medium: "extract_air", airStream: "outdoor_discharge" }));
    expect(exhaust.status).toBe(200);
    expect((await bodyOf<{ route: RouteDto }>(exhaust)).route.airStream).toBe("outdoor_discharge");
    const cleared = await put(routeBody({ id: route.id, system: "ventilation", airStream: null }));
    expect(cleared.status).toBe(200);
    expect((await bodyOf<{ route: RouteDto }>(cleared)).route.airStream).toBeNull();
  });

  it("retains optional silencers through old and new edits without assigning a nominal size", async () => {
    const duct = { system: "ventilation", medium: "supply_air" };
    const created = await put(routeBody({ ...duct, ductFitting: "silencer" }));
    expect(created.status).toBe(200);
    const { route } = await bodyOf<{ route: RouteDto }>(created);
    expect(route).toMatchObject({ ductFitting: "silencer", nominalSize: null });
    expect(route.diameterM).toBeUndefined();
    expect(routeWrite(route)).toMatchObject({ ductFitting: "silencer" });

    const renamed = await put(routeBody({ ...duct, id: route.id, name: "Renamed by older client" }));
    expect(renamed.status).toBe(200);
    const read = await bodyOf<{ routes: RouteDto[] }>(await list());
    expect(read.routes[0]).toMatchObject({ ductFitting: "silencer", name: "Renamed by older client" });

    const invalid = await put(routeBody({ id: route.id, ductFitting: "silencer" }));
    expect(invalid.status).toBe(400);
    expect(await bodyOf(invalid)).toMatchObject({ error: "duct_fitting_medium_mismatch" });
    const cleared = await put(routeBody({ ...duct, id: route.id, ductFitting: null }));
    expect(cleared.status).toBe(200);
    expect((await bodyOf<{ route: RouteDto }>(cleared)).route.ductFitting).toBeNull();
    expect((await put(routeBody({ ...duct, id: route.id, ductFitting: "silencer" }))).status).toBe(200);
    const converted = await put(routeBody({ id: route.id, medium: "cold_water" }));
    expect(converted.status).toBe(200);
    expect((await bodyOf<{ route: RouteDto }>(converted)).route.ductFitting).toBeNull();
  });

  it("accepts retained out-of-service runs and rejects contradictory flow fields", async () => {
    const rejected = await put(routeBody({ flowDirection: "forward" }));
    expect(rejected.status).toBe(400);
    const rejectedPlan = await put(routeBody({ lifecycle: "planned", installedOn: null, flowState: "active" }));
    expect(rejectedPlan.status).toBe(400);
    const retained = await put(routeBody({ flowState: "inactive", installedOn: null }));
    expect(retained.status).toBe(200);
    const { route } = await bodyOf<{ route: RouteDto }>(retained);
    expect(route).toMatchObject({ lifecycle: "installed", flowState: "inactive", flowDirection: "unknown" });
    expect(route.removedAt).toBeUndefined();
  });

  it("rounds coordinates to millimetres, because that is what the model is honest to", async () => {
    const res = await put(
      routeBody({
        points: [
          { position: [1.00049, 0.4, 1], floorId: "f-lower", roomId: "r-l-a" },
          { position: [3.00051, 0.4, 1], floorId: "f-lower", roomId: "r-l-a" },
        ],
      }),
    );
    const { route } = await bodyOf<{ route: RouteDto }>(res);
    expect(route.points[0]?.[0]).toBe(1);
    expect(route.points[1]?.[0]).toBe(3.001);
  });

  it("refuses a coordinate read in an exploded view (422)", async () => {
    const res = await PUT(
      jsonRequest(`/api/house-model/${h.modelId}/routes`, "PUT", {
        ...routeBody(),
        viewMode: "exploded",
      }),
      ctx({ modelId: h.modelId }),
    );
    expect(res.status).toBe(422);
    expect(await bodyOf<{ error: string }>(res)).toMatchObject({ error: "presentation_view_mode" });
    expect(h.handle.db.select().from(infraRoute).all()).toHaveLength(0);
  });

  it("refuses a stale fingerprint (409)", async () => {
    const res = await put({ ...routeBody(), fingerprint: "0000000000000000" });
    expect(res.status).toBe(409);
    expect(await bodyOf<{ error: string }>(res)).toMatchObject({ error: "stale_fingerprint" });
  });

  it("answers 409 model_revision_missing when nothing has been imported yet", async () => {
    // Remove the seeded revision: this is the state the workspace falls back to a session store in.
    h.handle.db.delete(modelRevision).where(eq(modelRevision.id, h.revisionId)).run();
    const res = await put(routeBody());
    expect(res.status).toBe(409);
    expect(await bodyOf<{ error: string }>(res)).toMatchObject({ error: "model_revision_missing" });
  });

  it("refuses a point outside the package's own bounds", async () => {
    const res = await put(
      routeBody({
        points: [
          { position: [1, 0.4, 1], floorId: "f-lower" },
          { position: [900, 0.4, 1], floorId: "f-lower" },
        ],
      }),
    );
    expect(res.status).toBe(400);
    expect(await bodyOf<{ error: string }>(res)).toMatchObject({ error: "out_of_bounds" });
  });

  it("refuses ids the package does not know", async () => {
    const badRoom = await put(
      routeBody({
        points: [
          { position: [1, 0.4, 1], floorId: "f-lower", roomId: "r-nope" },
          { position: [3, 0.4, 1], floorId: "f-lower", roomId: "r-l-a" },
        ],
      }),
    );
    expect(badRoom.status).toBe(400);
    expect(await bodyOf<{ error: string }>(badRoom)).toMatchObject({ error: "unknown_room" });

    const badSurface = await put(routeBody({ offsetSurfaceId: "s-nope", offsetM: 0.02 }));
    expect(badSurface.status).toBe(400);
    expect(await bodyOf<{ error: string }>(badSurface)).toMatchObject({ error: "unknown_surface" });
  });

  it("stores the depth and the offset from a real wall surface", async () => {
    const res = await put(
      routeBody({ depthM: -0.04, offsetSurfaceId: "s-w-l-ab--r-l-a", offsetM: 0.02 }),
    );
    const { route } = await bodyOf<{ route: RouteDto }>(res);
    expect(route.depthM).toBe(-0.04);
    expect(route.offsetFrom).toEqual({
      surfaceId: "s-w-l-ab--r-l-a",
      kind: "wall",
      offsetM: 0.02,
    });
  });

  it("keeps a specific medium across a workspace round trip", async () => {
    const created = await bodyOf<{ route: RouteDto }>(await put(routeBody({ medium: "hot_water" })));
    expect(created.route.medium).toBe("hot_water");

    // The workspace only knows `system: 'water'`; the stored medium must survive.
    const resaved = await bodyOf<{ route: RouteDto }>(
      await put(routeBody({ id: created.route.id, system: "water" })),
    );
    expect(resaved.route.id).toBe(created.route.id);
    expect(resaved.route.medium).toBe("hot_water");
  });

  it("refuses a medium that contradicts the stated system", async () => {
    const res = await put(routeBody({ system: "network", medium: "hot_water" }));
    expect(res.status).toBe(400);
    expect(await bodyOf<{ error: string }>(res)).toMatchObject({
      error: "medium_system_mismatch",
    });
  });

  it("replaces the polyline wholesale rather than leaving a hole in seq", async () => {
    const created = await bodyOf<{ route: RouteDto }>(await put(routeBody()));
    await put(
      routeBody({
        id: created.route.id,
        points: [
          { position: [1, 0.4, 1], floorId: "f-lower", roomId: "r-l-a" },
          { position: [2, 0.4, 1], floorId: "f-lower", roomId: "r-l-a" },
          { position: [3, 0.4, 1], floorId: "f-lower", roomId: "r-l-b" },
        ],
      }),
    );
    const points = h.handle.db
      .select()
      .from(infraRoutePoint)
      .where(eq(infraRoutePoint.routeId, created.route.id))
      .all();
    expect(points.map((p) => p.seq).sort()).toEqual([0, 1, 2]);
  });

  it("stamps today as the removal date when a route is saved as removed with none", async () => {
    const { route } = await bodyOf<{ route: RouteDto }>(
      await put(routeBody({ lifecycle: "removed" })),
    );
    expect(route.removedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("refuses a removal date before the installation date", async () => {
    const res = await put(
      routeBody({ lifecycle: "removed", installedOn: "2020-01-01", removedOn: "2019-01-01" }),
    );
    expect(res.status).toBe(400);
    expect(await bodyOf<{ error: string }>(res)).toMatchObject({
      error: "removed_before_installed",
    });
  });

  it("refuses references that do not exist, naming which one", async () => {
    const badProject = await put(routeBody({ projectId: "does-not-exist" }));
    expect(badProject.status).toBe(409);
    expect(await bodyOf<{ error: string }>(badProject)).toMatchObject({
      error: "unknown_project",
    });

    const badAsset = await put(
      routeBody({
        points: [
          { position: [1, 0.4, 1], floorId: "f-lower", assetId: "nope" },
          { position: [3, 0.4, 1], floorId: "f-lower" },
        ],
      }),
    );
    expect(badAsset.status).toBe(409);
    expect(await bodyOf<{ error: string }>(badAsset)).toMatchObject({ error: "unknown_asset" });
  });

  it("accepts a project and an asset that do exist", async () => {
    const projectId = seedProject(h.handle);
    const assetId = seedAsset(h.handle, "Manifold");
    const { route } = await bodyOf<{ route: RouteDto }>(
      await put(
        routeBody({
          projectId,
          points: [
            { position: [1, 0.4, 1], floorId: "f-lower", assetId, pointKind: "valve" },
            { position: [3, 0.4, 1], floorId: "f-lower" },
          ],
        }),
      ),
    );
    expect(route.projectId).toBe(projectId);
    expect(route.renovationId).toBe(projectId);
    expect(route.pointKinds[0]).toBe("valve");
  });
});

describe("GET routes", () => {
  it("preserves both ends of a two-floor riser through read and re-save", async () => {
    const pointPlaces = [
      { floorId: "f-lower", roomId: "r-l-a" },
      { floorId: "f-upper", roomId: "r-u-a" },
    ];
    const createdResponse = await put(routeBody({ points: [
      { position: [1, .4, 1], ...pointPlaces[0] },
      { position: [1, 3.1, 1], ...pointPlaces[1] },
    ] }));
    expect(createdResponse.status).toBe(200);
    const created = await bodyOf<{ route: RouteDto }>(createdResponse);
    expect(created.route.pointPlaces).toEqual(pointPlaces);
    const reread = await bodyOf<{ routes: RouteDto[] }>(await list());
    expect(reread.routes[0]?.pointPlaces).toEqual(pointPlaces);
    const saved = await put({ fingerprint: h.fingerprint, viewMode: "normal", route: routeWrite(reread.routes[0]!) });
    expect(saved.status).toBe(200);
    expect((await bodyOf<{ route: RouteDto }>(saved)).route.pointPlaces).toEqual(pointPlaces);
  });

  it("returns nothing (not an error) before anything is drawn", async () => {
    const body = await bodyOf<{ routes: RouteDto[]; stale: string[] }>(await list());
    expect(body.routes).toEqual([]);
    expect(body.stale).toEqual([]);
  });

  it("round-trips a saved route", async () => {
    const created = await bodyOf<{ route: RouteDto }>(await put(routeBody()));
    const body = await bodyOf<{ routes: RouteDto[] }>(await list());
    expect(body.routes).toHaveLength(1);
    expect(body.routes[0]).toMatchObject({
      id: created.route.id,
      name: "Kitchen cold water",
      certainty: "observed",
      points: [
        [1, 0.4, 1],
        [3, 0.4, 1],
      ],
    });
  });

  it("reports a route whose floor id the package no longer knows, instead of dropping it", async () => {
    const created = await bodyOf<{ route: RouteDto }>(await put(routeBody()));
    h.handle.db
      .update(infraRoutePoint)
      .set({ floorId: "f-gone" })
      .where(eq(infraRoutePoint.routeId, created.route.id))
      .run();

    const body = await bodyOf<{ routes: RouteDto[]; stale: string[] }>(await list());
    expect(body.stale).toEqual([created.route.id]);
    expect(body.routes).toHaveLength(1);
    expect(body.routes[0]?.needsReconciliation).toBe(true);
    expect(body.routes[0]?.segments[0]?.floorId).toBeNull();
  });

  it("serves the project options the inspector's picker needs", async () => {
    const projectId = seedProject(h.handle, "Bathroom 2024");
    const res = await GET(
      jsonRequest(`/api/house-model/${h.modelId}/routes?options=projects`, "GET"),
      ctx({ modelId: h.modelId }),
    );
    const body = await bodyOf<{ projects: Array<{ id: string; name: string }> }>(res);
    expect(body.projects).toEqual([{ id: projectId, name: "Bathroom 2024", status: "in_progress" }]);
  });
});

describe("DELETE routes/[routeId]", () => {
  const remove = (routeId: string, hard = true) => DELETE(
    jsonRequest(`/api/house-model/${h.modelId}/routes/${routeId}${hard ? "?hard=1" : ""}`, "DELETE"),
    ctx({ modelId: h.modelId, routeId }),
  );

  it("requires a fresh session before erasing a route", async () => {
    const { route } = await bodyOf<{ route: RouteDto }>(await put(routeBody()));
    vi.mocked(requireFreshSession).mockRejectedValueOnce(new UnauthorizedError());
    expect((await remove(route.id)).status).toBe(401);
    expect(h.handle.db.select().from(infraRoute).get()?.id).toBe(route.id);
  });

  it("keeps historical links on removal and allows erasure only after unlinking", async () => {
    const systemId = seedSystem();
    const projectId = seedProject(h.handle);
    const { route } = await bodyOf<{ route: RouteDto }>(await put(routeBody({ systemId, projectId })));
    const { id } = route;
    writeTx(h.handle.db, tx => tx.insert(projectLink).values({
      id: newId(), projectId, entityKind: "infra_route", entityId: id,
    }).run());
    const removed = await bodyOf<{ route: RouteDto }>(await remove(id, false));
    expect(removed.route).toMatchObject({ lifecycle: "removed", systemId, projectId, pointIds: route.pointIds });
    const linked = await remove(id);
    expect(linked.status).toBe(409);
    expect(await bodyOf(linked)).toMatchObject({ error: "route_has_system" });
    const reviewed = h.handle.db.select().from(infraRoute).where(eq(infraRoute.id, id)).get()!;
    const target = h.handle.db.select().from(system).where(eq(system.id, systemId)).get()!;
    expect(await changeSystemRoutes({
      systemId, expectedSystemUpdatedAtMs: target.updatedAtMs, operation: "unlink", idempotencyKey: newId(),
      routes: [{ id, modelRevisionId: reviewed.modelRevisionId, updatedAtMs: reviewed.updatedAtMs }],
    })).toMatchObject({ ok: true, data: { changedCount: 1 } });
    expect(h.handle.db.select().from(infraRoute).get()).toMatchObject({
      systemId: null, lifecycle: "removed", removedOn: removed.route.removedAt, projectId,
    });
    const referenced = await remove(id);
    expect(referenced.status).toBe(409);
    expect(await bodyOf(referenced)).toMatchObject({ error: "route_has_projects" });
    expect(h.handle.db.select().from(infraRoutePoint).all()).toHaveLength(2);
    writeTx(h.handle.db, tx => tx.delete(projectLink).where(eq(projectLink.entityId, id)).run());
    expect((await remove(id)).status).toBe(204);
  });

  it("is soft by default: lifecycle becomes removed and the date is stamped", async () => {
    const created = await bodyOf<{ route: RouteDto }>(await put(routeBody()));
    const res = await DELETE(
      jsonRequest(`/api/house-model/${h.modelId}/routes/${created.route.id}`, "DELETE"),
      ctx({ modelId: h.modelId, routeId: created.route.id }),
    );
    expect(res.status).toBe(200);
    const body = await bodyOf<{ route: RouteDto; softDeleted: boolean }>(res);
    expect(body.softDeleted).toBe(true);
    expect(body.route.lifecycle).toBe("removed");
    expect(body.route.removedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const rows = h.handle.db.select().from(infraRoute).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.lifecycle).toBe("removed");
    // The path is still there: "why is there a capped stub behind this panel?" stays answerable.
    expect(
      h.handle.db
        .select()
        .from(infraRoutePoint)
        .where(eq(infraRoutePoint.routeId, created.route.id))
        .all(),
    ).toHaveLength(2);
  });

  it("does not rewrite an existing removal date on a second delete", async () => {
    const created = await bodyOf<{ route: RouteDto }>(
      await put(routeBody({ lifecycle: "removed", removedOn: "2019-05-01" })),
    );
    const res = await DELETE(
      jsonRequest(`/api/house-model/${h.modelId}/routes/${created.route.id}`, "DELETE"),
      ctx({ modelId: h.modelId, routeId: created.route.id }),
    );
    const body = await bodyOf<{ route: RouteDto }>(res);
    expect(body.route.removedAt).toBe("2019-05-01");
  });

  it("erases a wrongly drawn run with ?hard=1, taking its points with it", async () => {
    const created = await bodyOf<{ route: RouteDto }>(await put(routeBody()));
    const res = await DELETE(
      jsonRequest(`/api/house-model/${h.modelId}/routes/${created.route.id}?hard=1`, "DELETE"),
      ctx({ modelId: h.modelId, routeId: created.route.id }),
    );
    expect(res.status).toBe(204);
    expect(h.handle.db.select().from(infraRoute).all()).toHaveLength(0);
    expect(h.handle.db.select().from(infraRoutePoint).all()).toHaveLength(0);
  });

  it("404s on an unknown route", async () => {
    const res = await DELETE(
      jsonRequest(`/api/house-model/${h.modelId}/routes/nope`, "DELETE"),
      ctx({ modelId: h.modelId, routeId: "nope" }),
    );
    expect(res.status).toBe(404);
  });
});
