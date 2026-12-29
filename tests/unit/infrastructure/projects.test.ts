/**
 * Project writes and the polymorphic link validation.
 *
 * `project_link` is the one place in this slice where SQLite cannot enforce the reference, so the
 * service layer has to. What is asserted here is that it actually does — and that deleting a
 * project deletes the **container**, never the equipment, completions or routes it pointed at.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { SESSION_USER_ID } = vi.hoisted(() => ({
  SESSION_USER_ID: "01900000-0000-7000-8000-000000000001",
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/server/auth/session", () => ({
  requireSession: async () => ({ user: { id: SESSION_USER_ID } }),
  requireFreshSession: async () => ({ user: { id: SESSION_USER_ID } }),
  getSession: async () => ({ user: { id: SESSION_USER_ID } }),
  UnauthorizedError: class UnauthorizedError extends Error {
    readonly status = 401 as const;
  },
}));

import { eq } from "drizzle-orm";
import { writeTx } from "@/db/client";
import {
  asset, assetPlacement, householdSetting, location, maintenanceOccurrence, modelNode,
  part, project, projectLink, serviceDocument, system, systemAsset,
} from "@/db/schema";
import { searchLinkCandidates } from "@/server/queries/infrastructure/linkSearch";
import {
  addProjectLink,
  createProject,
  deleteProject,
  removeProjectLink,
  updateProject,
} from "@/server/actions/infrastructure/projects";
import { linkCandidates, listProjects, readProject } from "@/server/queries/infrastructure/projects";
import { seedAsset, setupHarness, teardownHarness, type Harness } from "./harness";

let h: Harness;

beforeEach(async () => {
  h = await setupHarness();
});

afterEach(() => {
  teardownHarness(h);
});

/** Unwrap an `ActionResult`, failing the test with the server's own code when it is not ok. */
function ok<T>(result: { ok: true; data: T } | { ok: false; error: string; details?: unknown }): T {
  if (!result.ok) throw new Error(`action failed: ${result.error}`);
  return result.data;
}

const fields = {
  name: "Bathroom renovation",
  kind: "renovation" as const,
  status: "in_progress" as const,
  startedOn: "2024-03-01",
  endedOn: null,
  budgetCents: 450000,
  actualCostCents: 481240,
  currency: "EUR",
  summary: "New floor drain, tiles and ventilation.",
  notes: null,
};

describe("createProject / updateProject", () => {
  it("stores the costs as integer cents", async () => {
    const { id } = ok(await createProject(fields));
    const row = h.handle.db.select().from(project).all()[0];
    expect(row?.id).toBe(id);
    expect(row?.budgetCents).toBe(450000);
    expect(row?.actualCostCents).toBe(481240);
    expect(row?.currency).toBe("EUR");

    const summaries = listProjects(h.handle.db);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.linkCount).toBe(0);
  });

  it("refuses an end date with no start date, and an end before the start", async () => {
    const noStart = await createProject({ ...fields, startedOn: null, endedOn: "2024-06-01" });
    expect(noStart.ok).toBe(false);
    if (!noStart.ok) expect(noStart.error).toBe("ended_without_started");

    const backwards = await createProject({
      ...fields,
      startedOn: "2024-06-01",
      endedOn: "2024-03-01",
    });
    expect(backwards.ok).toBe(false);
    if (!backwards.ok) expect(backwards.error).toBe("ended_before_started");
  });

  it("updates the row it is given, and 404s on one that is gone", async () => {
    const { id } = ok(await createProject(fields));
    ok(await updateProject({ ...fields, id, status: "done", endedOn: "2024-06-01" }));
    const row = h.handle.db.select().from(project).all()[0];
    expect(row?.status).toBe("done");
    expect(row?.endedOn).toBe("2024-06-01");

    const missing = await updateProject({ ...fields, id: "nope" });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toBe("not_found");
  });
});

describe("project links", () => {
  it("finds the right same-name unit by room, saved marker, model and system before paging", async () => {
    const { db } = h.handle;
    const { id: projectId } = ok(await createProject(fields));
    const stamps = { createdAtMs: 1, updatedAtMs: 1 };
    const revisionId = h.revisionId;
    const current = seedAsset(h.handle, "Zone fixture");
    const former = seedAsset(h.handle, "Zone fixture");
    const outside = seedAsset(h.handle, "Zone fixture");
    writeTx(db, tx => {
      tx.update(householdSetting).set({ currentModelId: h.modelId, currentModelRevisionId: revisionId })
        .where(eq(householdSetting.id, "household")).run();
      tx.insert(modelNode).values([
        { id: "fl", revisionId, kind: "floor", nodeId: "f-lower", name: "Lower" },
        { id: "rm", revisionId, kind: "room", nodeId: "r-l-a", parentNodeId: "f-lower", name: "Room A" },
      ]).run();
      tx.insert(location).values([
        { id: "site", kind: "property", slug: "site", name: "Site", ...stamps },
        { id: "building", parentId: "site", kind: "building", slug: "main", name: "Main", ...stamps },
        { id: "floor", parentId: "building", kind: "floor", slug: "floor", name: "Lower",
          modelNodeId: "f-lower", modelRevisionId: revisionId, ...stamps },
        { id: "room", parentId: "floor", kind: "room", slug: "test", name: "Keittiö",
          modelNodeId: "r-l-a", modelRevisionId: revisionId, ...stamps },
      ]).run();
      tx.update(asset).set({ status: "retired", removedOn: "2026-09-10", replacedByAssetId: current, locationId: "room" })
        .where(eq(asset.id, former)).run();
      tx.update(asset).set({ replacesAssetId: former, modelName: "B42", serialNumber: "not-shown" })
        .where(eq(asset.id, current)).run();
      const marker = { modelRevisionId: revisionId, posX: 1, posY: 1, posZ: 1, ...stamps };
      tx.insert(assetPlacement).values([
        { ...marker, id: "light", assetId: current, modelNodeId: "r-l-a", symbol: "ceiling_lamp" },
        { ...marker, id: "yard", assetId: outside, modelNodeId: "f-lower", symbol: "wall_lamp" },
        { ...marker, id: "old", assetId: former, modelNodeId: "r-l-a", symbol: "ceiling_lamp" },
      ]).run();
      tx.insert(system).values({ id: "line", kind: "electrical", name: "Fixture circuit", ...stamps }).run();
      tx.insert(systemAsset).values([{ assetId: current, systemId: "line" }, { assetId: outside, systemId: "line" }]).run();
      tx.insert(asset).values(Array.from({ length: 25 }, (_, n) => ({
        id: `other-${n}`, name: "A fixture", category: "other" as const, status: "installed" as const, ...stamps,
      }))).run();
      tx.insert(projectLink).values([current, outside, former].map(entityId => ({
        id: entityId, projectId, entityId, entityKind: "asset" as const,
      }))).run();
    });

    const first = searchLinkCandidates(db, "asset", "fixture");
    const second = searchLinkCandidates(db, "asset", "fixture", 25);
    expect(first.hasMore).toBe(true);
    expect(first.candidates).toHaveLength(25);
    expect(second.hasMore).toBe(false);
    expect(second.candidates.map(item => item.id).sort()).toEqual([current, outside, former].sort());
    const matches = (query: string) => searchLinkCandidates(db, "asset", query).candidates;
    const chosen = matches("lights b42   CIRCUIT keittio zone in service");
    expect(chosen).toMatchObject([{ id: current, label: "Zone fixture" }]);
    expect(chosen[0]?.hint).toContain("Room from House · Lower · Keittiö");
    expect(chosen[0]?.hint).toContain("Ceiling lamp");
    expect(JSON.stringify(chosen)).not.toContain("not-shown");
    expect(matches("map level wall")).toMatchObject([{ id: outside, hint: expect.stringContaining("Map level only · Lower") }]);
    expect(matches("replaced keittio")).toMatchObject([{ id: former, hint: expect.stringContaining("Replaced") }]);
    expect(matches("replaced lights")).toEqual([]);
    expect(matches("%%")).toEqual([]);
    expect(searchLinkCandidates(db, "system", "zone electrical").candidates)
      .toMatchObject([{ id: "line", label: "Fixture circuit", hint: expect.stringContaining("Includes Zone fixture") }]);
    const links = readProject(db, projectId)!.links;
    for (const candidate of second.candidates) {
      expect(links.find(link => link.entityId === candidate.id)).toMatchObject({
        label: candidate.label, hint: candidate.hint, href: `/equipment/${candidate.id}`,
      });
    }

    writeTx(db, tx => tx.update(assetPlacement).set({ needsReconciliation: true })
      .where(eq(assetPlacement.id, "light")).run());
    expect(matches("ceiling")).toEqual([]);
    expect(matches("keittio b42")).toEqual([]);
    expect(matches("b42")).toMatchObject([{ id: current }]);
  });

  it("batches links by kind even when records share IDs, including archived systems and missing records", async () => {
    const { db, sqlite } = h.handle;
    const { id: projectId } = ok(await createProject(fields));
    const stamps = { createdAtMs: 1, updatedAtMs: 1 };
    const ids = Array.from({ length: 15 }, (_, i) => `record-${i}`);
    writeTx(db, tx => {
      for (const id of ids) {
        tx.insert(asset).values({ id, name: "Inlet", category: "hvac", status: "installed", ...stamps }).run();
        tx.insert(system).values({ id, name: "Air", kind: "ventilation", status: "decommissioned", ...stamps }).run();
        tx.insert(part).values({ id, name: "Filter", trackingMode: "discrete", unit: "pcs", ...stamps }).run();
        tx.insert(maintenanceOccurrence).values({
          id, source: "manual", title: "Replace", status: "due", dueDate: "2026-09-13",
          originalDueDate: "2026-09-13", assignmentMode: "shared", assetId: id, ...stamps,
        }).run();
        tx.insert(serviceDocument).values({ id, kind: "report", assetId: id, documentNo: "123", ...stamps }).run();
      }
      for (const entityKind of ["asset", "system", "part", "occurrence", "service_document"] as const) {
        tx.insert(projectLink).values([...ids, "gone"].map(entityId => ({
          id: `${entityKind}-${entityId}`, projectId, entityId, entityKind,
        }))).run();
      }
    });
    const prepare = vi.spyOn(sqlite, "prepare");
    try {
      const links = readProject(db, projectId)!.links;
      expect(links).toHaveLength(80);
      expect(prepare.mock.calls.filter(([statement]) => /^select/i.test(statement)).length).toBeLessThan(12);
      const targets = links.filter(link => link.entityId === "record-0");
      expect(targets).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: "Inlet", href: "/equipment/record-0" }),
        expect.objectContaining({ label: "Air", hint: "Ventilation · Decommissioned", href: "/equipment/systems?system=record-0" }),
        expect.objectContaining({ label: "Filter", href: "/supplies/record-0" }),
        expect.objectContaining({ label: "Replace", href: "/tasks/record-0" }),
        expect.objectContaining({ label: "report 123", href: "/documents/record-0" }),
      ]));
      expect(links.filter(link => link.label === null && link.href === null)).toHaveLength(5);
    } finally {
      prepare.mockRestore();
    }
  });

  it("refuses a link to something that does not exist", async () => {
    const { id } = ok(await createProject(fields));
    const result = await addProjectLink({
      projectId: id,
      entityKind: "asset",
      entityId: "does-not-exist",
      role: null,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("not_found");
    expect(h.handle.db.select().from(projectLink).all()).toHaveLength(0);
  });

  it("links something that does exist, and resolves its name back", async () => {
    const { id } = ok(await createProject(fields));
    const assetId = seedAsset(h.handle, "Floor drain");
    ok(
      await addProjectLink({
        projectId: id,
        entityKind: "asset",
        entityId: assetId,
        role: "replaced",
      }),
    );

    const detail = readProject(h.handle.db, id);
    expect(detail?.links).toHaveLength(1);
    expect(detail?.links[0]).toMatchObject({
      entityKind: "asset",
      entityId: assetId,
      role: "replaced",
      label: "Floor drain",
    });
  });

  it("refuses the same link twice", async () => {
    const { id } = ok(await createProject(fields));
    const assetId = seedAsset(h.handle);
    ok(await addProjectLink({ projectId: id, entityKind: "asset", entityId: assetId, role: null }));
    const again = await addProjectLink({
      projectId: id,
      entityKind: "asset",
      entityId: assetId,
      role: null,
    });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error).toBe("link_exists");
  });

  it("shows a link whose target has since disappeared as missing, never as a plausible name", () => {
    const projectId = "01900000-0000-7000-8000-0000000000aa";
    h.handle.sqlite
      .prepare(
        `INSERT INTO project (id, name, kind, status, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?)`,
      )
      .run(projectId, "Old works", "repair", "done", Date.now(), Date.now());
    h.handle.sqlite
      .prepare(
        `INSERT INTO project_link (id, project_id, entity_kind, entity_id) VALUES (?,?,?,?)`,
      )
      .run("link-1", projectId, "asset", "vanished");

    const detail = readProject(h.handle.db, projectId);
    expect(detail?.links[0]?.label).toBeNull();
    expect(detail?.links[0]?.entityId).toBe("vanished");
  });

  it("unlinks without touching what was linked", async () => {
    const { id } = ok(await createProject(fields));
    const assetId = seedAsset(h.handle, "Extractor fan");
    ok(await addProjectLink({ projectId: id, entityKind: "asset", entityId: assetId, role: null }));
    const linkId = h.handle.db.select().from(projectLink).all()[0]?.id as string;

    ok(await removeProjectLink({ linkId }));
    expect(h.handle.db.select().from(projectLink).all()).toHaveLength(0);
    expect(h.handle.db.select().from(asset).all()).toHaveLength(1);
  });

  it("offers pickable candidates for the kinds that have names", async () => {
    const assetId = seedAsset(h.handle, "Floor drain");
    const candidates = linkCandidates(h.handle.db);
    expect(candidates.asset).toEqual([{ id: assetId, label: "Floor drain" }]);
    // Tasks and completions are deliberately not offered here.
    expect(candidates.occurrence).toBeUndefined();
    expect(candidates.completion).toBeUndefined();
  });
});

describe("deleteProject", () => {
  it("removes the container and its links, and nothing they pointed at", async () => {
    const { id } = ok(await createProject(fields));
    const assetId = seedAsset(h.handle, "Floor drain");
    ok(await addProjectLink({ projectId: id, entityKind: "asset", entityId: assetId, role: null }));

    ok(await deleteProject({ id }));
    expect(h.handle.db.select().from(project).all()).toHaveLength(0);
    expect(h.handle.db.select().from(projectLink).all()).toHaveLength(0);
    expect(h.handle.db.select().from(asset).all()).toHaveLength(1);
  });

  it("404s on a project that is already gone", async () => {
    const result = await deleteProject({ id: "nope" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("not_found");
  });
});
