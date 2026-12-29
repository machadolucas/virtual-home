/**
 * `GET /api/search` — the header search's index.
 *
 * The surface used to say "Search is not connected yet", which was honest but useless. These
 * tests pin the two things that make it trustworthy: it never answers without a session, and it
 * never claims to have shown everything when it capped the list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { SESSION_USER_ID } = vi.hoisted(() => ({
  SESSION_USER_ID: "01900000-0000-7000-8000-000000000001",
}));

vi.mock("server-only", () => ({}));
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
  asset, assetHaLink, assetPlacement, haDevice, householdSetting, location, modelNode,
  part, partLot, projectLink, storagePlace, system, systemAsset,
} from "@/db/schema";
import { readProject } from "@/server/queries/infrastructure/projects";
import { searchRecords } from "@/server/queries/search";
import { GET } from "@/app/api/search/route";
import { bodyOf, jsonRequest, seedAsset, seedProject, setupHarness, teardownHarness, type Harness } from "./harness";

interface SearchBody {
  query: string;
  groups: { kind: string; label: string; hits: { label: string; href: string }[]; hasMore: boolean }[];
}

let h: Harness;

beforeEach(async () => {
  h = await setupHarness();
});

afterEach(() => {
  teardownHarness(h);
});

const search = (q: string, extra: Record<string, string> = {}) =>
  GET(jsonRequest(`/api/search?${new URLSearchParams({ q, ...extra })}`, "GET"), {
    params: Promise.resolve({}),
  } as never);

describe("global search", () => {
  it("can open an empty section by its heading or the terms used in Today", async () => {
    for (const [q, label, href] of [
      ["  MAINTENANCE  PLANS  ", "Maintenance plans", "/plans"],
      ["  SYSTEMS  ", "Systems", "/equipment/systems"],
      ["instructions", "Procedures", "/procedures"],
      ["shopping list", "Shopping list", "/supplies/shopping"],
      ["manuals", "Manuals", "/documents?category=manuals"],
      ["service paperwork", "Service records", "/documents?category=service"],
      ["document library", "Documents", "/documents"],
      ["home improvements", "Projects", "/projects"],
    ] as const) {
      const body = await bodyOf<SearchBody>(await search(q));
      expect(body.groups).toHaveLength(1);
      expect(body.groups[0]).toMatchObject({
        kind: "sections", label: "Go to section", hits: [{ label, href }], hasMore: false,
      });
    }
  });

  it("keeps matching records alongside a destination and respects record filters", async () => {
    const id = seedAsset(h.handle, "Filter instructions binder");
    const result = await bodyOf<SearchBody>(await search("instructions"));
    expect(result.groups.map((group) => group.kind)).toEqual(["sections", "equipment"]);
    expect(result.groups[1]?.hits[0]?.href).toBe(`/equipment/${id}`);
    const named = await bodyOf<SearchBody>(await search("filter instructions"));
    expect(named.groups.map((group) => group.kind)).toEqual(["equipment"]);
    const filtered = await bodyOf<SearchBody>(await search("instructions", { kind: "equipment" }));
    expect(filtered.groups.map((group) => group.kind)).toEqual(["equipment"]);
    const later = await bodyOf<SearchBody>(await search("instructions", { offset: "8" }));
    expect(later.groups).toEqual([]);
  });

  it("finds equipment by name and hands back the href that opens it", async () => {
    const assetId = seedAsset(h.handle, "Kitchen extractor fan");

    const body = await bodyOf<SearchBody>(await search("extractor"));
    const equipment = body.groups.find((group) => group.kind === "equipment");
    expect(equipment?.hits.map((hit) => hit.label)).toContain("Kitchen extractor fan");
    expect(equipment?.hits[0]?.href).toBe(`/equipment/${assetId}`);
  });

  it("ranks normalized equipment names before partial matches and the current unit before its predecessor", () => {
    const partial = seedAsset(h.handle, "A: Mäki fan");
    const old = seedAsset(h.handle, "Mäki");
    const current = seedAsset(h.handle, "Mäki");
    writeTx(h.handle.db, tx => {
      tx.update(asset).set({ replacedByAssetId: current, status: "retired" }).where(eq(asset.id, old)).run();
    });
    const page = (offset: number) => searchRecords(h.handle.db, "MAKI", { kind: "equipment", limit: 1, offset })[0];
    expect(page(0)).toMatchObject({ hasMore: true, hits: [{ id: current, secondary: "In service" }] });
    expect(page(1)).toMatchObject({ hasMore: true, hits: [{ id: old, secondary: "Replaced" }] });
    expect(page(2)).toMatchObject({ hasMore: false, hits: [{ id: partial }] });
    expect(page(3)).toBeUndefined();
  });

  it("uses the floor to distinguish rooms and their equipment, without widening literal serial matches", () => {
    const upper = seedAsset(h.handle, "Säätö");
    const lower = seedAsset(h.handle, "Säätö");
    const stamps = { createdAtMs: 1, updatedAtMs: 1 };
    writeTx(h.handle.db, tx => {
      tx.insert(location).values([
        { id: "site", kind: "property", slug: "site", name: "Site", ...stamps },
        { id: "house", kind: "building", slug: "house", parentId: "site", name: "House", ...stamps },
        { id: "up", kind: "floor", slug: "up", parentId: "house", name: "Yläkerta", ...stamps },
        { id: "down", kind: "floor", slug: "down", parentId: "house", name: "Alakerta", ...stamps },
        { id: "a", kind: "room", slug: "a", parentId: "down", name: "Käytävä", ...stamps },
        { id: "b", kind: "room", slug: "b", parentId: "up", name: "Käytävä", ...stamps },
      ]).run();
      tx.update(asset).set({ locationId: "a", serialNumber: "FÖ-5_8" }).where(eq(asset.id, lower)).run();
      tx.update(asset).set({ locationId: "b", modelName: "Sää 43" }).where(eq(asset.id, upper)).run();
    });
    const hits = (query: string, kind = "equipment") => searchRecords(h.handle.db, query, { kind })[0]?.hits ?? [];
    expect(hits("kaytava", "rooms").map(hit => hit.id)).toEqual(["a", "b"]);
    expect(hits("kaytava  YLA", "rooms")).toMatchObject([{ id: "b", secondary: "Yläkerta · Equipment list" }]);
    expect(hits("yla saa 43 kaytava")).toMatchObject([{ id: upper, secondary: "In service · Käytävä · Yläkerta · Sää 43" }]);
    expect(hits("kaytava alaker saato")).toMatchObject([{ id: lower }]);
    expect(hits("sa_to")).toEqual([]);
    expect(hits("kay%va", "rooms")).toEqual([]);
    expect(hits("FO-5_8")).toEqual([]);
    expect(hits("FÖ-5%8")).toEqual([]);
    expect(hits("Säätö FÖ-5_8")).toMatchObject([{ id: lower, secondary: "In service · Käytävä · Alakerta" }]);
  });

  it("explains a marker or reported product only when the typed words need it", () => {
    const id = seedAsset(h.handle, "Mäki pump");
    const stamps = { createdAtMs: 1, updatedAtMs: 1 };
    writeTx(h.handle.db, tx => {
      tx.update(householdSetting).set({ currentModelRevisionId: h.revisionId, currentModelId: h.modelId })
        .where(eq(householdSetting.id, "household")).run();
      tx.insert(modelNode).values({ id: "node", revisionId: h.revisionId, nodeId: "room", kind: "room", name: "Room" }).run();
      tx.insert(assetPlacement).values({
        id: "pin", assetId: id, modelRevisionId: h.revisionId, modelNodeId: "room", placementKind: "body",
        posX: 1, posY: 1, posZ: 1, symbol: "heat_pump_indoor", ...stamps,
      }).run();
      tx.insert(haDevice).values({
        deviceId: "device", firstSeenMs: 1, lastSeenMs: 1, modelCode: "AC-112", model: "Lämpö", serialNumber: "Example-778",
      }).run();
      tx.insert(assetHaLink).values({
        id: "link", assetId: id, linkKind: "device", haDeviceId: "device", role: "primary", linkState: "active", ...stamps,
      }).run();
    });
    const hits = (query: string) => searchRecords(h.handle.db, query, { kind: "equipment" })[0]?.hits ?? [];
    expect(hits("maki pump")).toMatchObject([{ id, secondary: "In service · Lämpö" }]);
    expect(hits("maki heating")).toMatchObject([{ id, secondary: expect.stringContaining("House symbol") }]);
    expect(hits("maki lampo")).toMatchObject([{ id, secondary: "In service · Product details from Home Assistant · Lämpö" }]);
    expect(hits("maki ac-112")).toMatchObject([{ id, secondary: expect.stringContaining("Home Assistant model · AC-112") }]);
    expect(hits("example-77")).toEqual([]);
    expect(hits("example-778")).toMatchObject([{ id, secondary: "In service · Serial number from Home Assistant · Lämpö" }]);
  });

  it("finds empty and decommissioned systems by name or kind and opens the exact system", async () => {
    const stamps = { createdAtMs: 1, updatedAtMs: 1 };
    const projectId = seedProject(h.handle);
    writeTx(h.handle.db, tx => {
      tx.insert(system).values([
        { id: "east", name: "East loop", kind: "heating", ...stamps },
        { id: "west", name: "West loop", kind: "heating", status: "decommissioned", ...stamps },
      ]).run();
      tx.insert(projectLink).values({ id: "link", projectId, entityKind: "system", entityId: "west" }).run();
    });
    const result = await bodyOf<SearchBody>(await search("HEATING", { kind: "systems" }));
    expect(result.groups).toMatchObject([{
      kind: "systems", label: "Systems", hasMore: false,
      hits: [
        { label: "East loop", href: "/equipment/systems?system=east", secondary: "Heating · Active" },
        { label: "West loop", href: "/equipment/systems?system=west", secondary: "Heating · Decommissioned" },
      ],
    }]);
    expect(readProject(h.handle.db, projectId)?.links[0]?.href).toBe(result.groups[0]?.hits[1]?.href);
    expect(searchRecords(h.handle.db, "west", { kind: "systems" })[0]?.hits.map(hit => hit.id)).toEqual(["west"]);
  });

  it("pages by system and shows the member that explains the match", () => {
    const hall = seedAsset(h.handle, "Hall pump");
    const porch = seedAsset(h.handle, "Porch pump");
    const stamps = { createdAtMs: 1, updatedAtMs: 1 };
    writeTx(h.handle.db, tx => {
      tx.insert(system).values([
        { id: "east", name: "East loop", kind: "heating", ...stamps },
        { id: "west", name: "West loop", kind: "heating", ...stamps },
      ]).run();
      tx.insert(systemAsset).values([
        { systemId: "east", assetId: porch },
        { systemId: "east", assetId: hall },
        { systemId: "west", assetId: porch },
      ]).run();
    });
    const results = (q: string, offset = 0) => searchRecords(h.handle.db, q, { kind: "systems", limit: 1, offset });
    expect(results("pump")).toMatchObject([{
      hasMore: true, hits: [{ id: "east", secondary: "Heating · Active · Includes Hall pump" }],
    }]);
    expect(results("pump", 1)).toMatchObject([{
      hasMore: false, hits: [{ id: "west", secondary: "Heating · Active · Includes Porch pump" }],
    }]);
    expect(results("porch heating east")).toMatchObject([{
      hasMore: false, hits: [{ id: "east", secondary: "Heating · Active · Includes Porch pump" }],
    }]);
    expect(results("east loop")[0]?.hits[0]?.secondary).toBe("Heating · Active");
    expect(results("hall porch")).toEqual([]);
    expect(results("pu%")).toEqual([]);
  });

  it("normalizes the system and one member together before paging, with one query for all members", () => {
    const unit = seedAsset(h.handle, "Tähtipumppu");
    const second = seedAsset(h.handle, "Käytävä");
    const stamps = { createdAtMs: 1, updatedAtMs: 1 };
    writeTx(h.handle.db, tx => {
      tx.insert(system).values([
        { id: "direct", name: "Lämmitys", kind: "heating", ...stamps },
        { id: "other", name: "A Lämmitys", kind: "heating", ...stamps },
      ]).run();
      tx.insert(systemAsset).values([
        { systemId: "direct", assetId: unit }, { systemId: "direct", assetId: second },
      ]).run();
    });
    const page = (q: string) => searchRecords(h.handle.db, q, { kind: "systems", limit: 1 })[0];
    expect(page("lammitys")).toMatchObject({ hasMore: true, hits: [{ id: "direct", secondary: "Heating · Active" }] });
    expect(page("tahti kaytava")).toBeUndefined();
    const queries = vi.spyOn(h.handle.sqlite, "prepare");
    try {
      expect(page("tahti heating lammitys")).toMatchObject({
        hasMore: false, hits: [{ id: "direct", secondary: "Heating · Active · Includes Tähtipumppu" }],
      });
      expect(queries).toHaveBeenCalledTimes(1);
    } finally {
      queries.mockRestore();
    }
  });

  it("finds equipment and supplies from words split across the name, room, shelf and model", async () => {
    const fan = seedAsset(h.handle, "Ceiling fan");
    const direct = seedAsset(h.handle, "Studio");
    const stamps = { createdAtMs: 1, updatedAtMs: 1 };
    writeTx(h.handle.db, tx => {
      tx.insert(location).values({ id: "property", name: "Test property", slug: "property", kind: "property", ...stamps }).run();
      tx.insert(location).values({ id: "studio", name: "Studio", slug: "studio", kind: "room", parentId: "property", ...stamps }).run();
      tx.update(asset).set({ locationId: "studio", modelName: "Air 42" }).where(eq(asset.id, fan)).run();
      tx.insert(storagePlace).values({ id: "cabinet", name: "Tall cabinet", locationId: "studio", ...stamps }).run();
      tx.insert(part).values({ id: "lamp", name: "Spare lamp", trackingMode: "discrete", unit: "pcs", defaultStoragePlaceId: "cabinet", ...stamps }).run();
    });
    const matches = (q: string, kind: string) => searchRecords(h.handle.db, q, { kind })[0]?.hits ?? [];
    expect(matches("42  studio fan", "equipment")).toMatchObject([{ id: fan, secondary: "In service · Studio · Air 42" }]);
    expect(matches("studio", "equipment").map(row => row.id)).toEqual([direct, fan]);
    expect(matches("cabinet lamp studio", "supplies")).toMatchObject([{ id: "lamp", secondary: "Tall cabinet · Studio" }]);
    expect(matches("fan missing", "equipment")).toEqual([]);
  });

  it("skips document text search when browsing another category", () => {
    seedAsset(h.handle, "Fan");
    const queries = vi.spyOn(h.handle.sqlite, "prepare");
    try {
      expect(searchRecords(h.handle.db, "fan", { kind: "equipment" })[0]?.hits).toHaveLength(1);
      const statements = () => queries.mock.calls.map(([statement]) => statement).join("\n");
      expect(statements()).not.toMatch(/attachment|ha_entity_rename/i);
      searchRecords(h.handle.db, "fan", { kind: "documents" });
      expect(statements()).toMatch(/attachment/i);
    } finally {
      queries.mockRestore();
    }
  });

  it("says nothing at all for a query too short to mean anything", async () => {
    seedAsset(h.handle, "Kitchen extractor fan");
    const body = await bodyOf<SearchBody>(await search("k"));
    expect(body.groups).toEqual([]);
  });

  it("finds recorded batches one supply at a time, including lots saved before tracking was switched off", () => {
    const stamps = { createdAtMs: 1, updatedAtMs: 1 };
    writeTx(h.handle.db, tx => {
      for (const [id, name, tracksLots] of [["a", "Alpha cartridge", true], ["b", "Beta cartridge", false]] as const) {
        tx.insert(part).values({ id, name, tracksLots, trackingMode: "discrete", unit: "pcs", ...stamps }).run();
      }
      tx.insert(partLot).values([
        { id: "long", partId: "a", label: "BX-20-extra", ...stamps },
        { id: "exact", partId: "a", label: "BX-20", ...stamps },
        { id: "other", partId: "a", label: "Red", ...stamps },
        { id: "old", partId: "b", label: "BX-20", ...stamps },
      ]).run();
    });
    const results = (q: string, offset = 0) => searchRecords(h.handle.db, q, { kind: "supplies", limit: 1, offset });
    for (const q of ["bx-20", "cartridge bx-20"]) {
      expect(results(q)).toMatchObject([{ hasMore: true, hits: [{ id: "a", href: "/supplies/a?lot=exact", secondary: "Lot BX-20" }] }]);
      expect(results(q, 1)).toMatchObject([{ hasMore: false, hits: [{ id: "b", href: "/supplies/b?lot=old" }] }]);
    }
    expect(results("cartridge")[0]?.hits[0]?.href).toBe("/supplies/a");
    expect(results("bx-20 red")).toEqual([]);
    expect(results("bx-2%")).toEqual([]);
  });

  it("omits a group with no matches rather than showing it empty", async () => {
    seedAsset(h.handle, "Kitchen extractor fan");
    const body = await bodyOf<SearchBody>(await search("extractor"));
    expect(body.groups.every((group) => group.hits.length > 0)).toBe(true);
    expect(body.groups.map((group) => group.kind)).not.toContain("supplies");
  });

  it("admits when the cap cut the list instead of implying that was all", async () => {
    for (let i = 0; i < 10; i++) seedAsset(h.handle, `Radiator valve ${i}`);

    const body = await bodyOf<SearchBody>(await search("radiator valve"));
    const equipment = body.groups.find((group) => group.kind === "equipment");
    expect(equipment?.hits).toHaveLength(8);
    expect(equipment?.hasMore).toBe(true);
  });

  it("treats the user's own wildcards as text, not as LIKE syntax", async () => {
    seedAsset(h.handle, "Boiler");
    // `%` would match everything if it were passed through to LIKE unescaped.
    const body = await bodyOf<SearchBody>(await search("%%"));
    expect(body.groups).toEqual([]);
  });
});
