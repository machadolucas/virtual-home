import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDbForTests, writeTx, type DbHandle } from "@/db/client";
import { modelRevision, surfaceColorOverride } from "@/db/schema";
import { GET, PATCH } from "@/app/api/house-model/[modelId]/colors/route";
import { ManifestSchema } from "@/house/model/schema";
import { defaultFinish } from "@/house/model/surfaceFinish";
import { requireSession, UnauthorizedError } from "@/server/auth/session";
import { currentPackageForRequest } from "@/server/house-model/http";
import type { CurrentPackage } from "@/server/house-model/package";
import raw from "../fixtures/model/house-model/model.json";
import { seedUser, testDb } from "../helpers/db";

vi.mock("server-only", () => ({}));
vi.mock("@/server/auth/session", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/auth/session")>(), requireSession: vi.fn(),
}));
vi.mock("@/server/house-model/http", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/house-model/http")>(), currentPackageForRequest: vi.fn(),
}));

const manifest = ManifestSchema.parse(raw);
const modelId = manifest.modelId;
const fingerprint = "4".repeat(64);
const pkg: CurrentPackage = {
  modelId, fingerprint, manifest, dir: "", assetFiles: new Map(), diagnostics: [], lock: null,
};
const context = { params: Promise.resolve({ modelId }) };
const endpoint = `http://localhost:3010/api/house-model/${modelId}/colors`;
const surface = manifest.surfaces.find(({ kind }) => kind === "floor")!;
const surfaceId = surface.id;
const revisionId = "fixture-revision";
let handle: DbHandle;

beforeEach(() => {
  handle = testDb();
  setDbForTests(handle);
  const user = seedUser(handle, { username: "surface-editor", name: "Synthetic Surface Editor" });
  vi.mocked(requireSession).mockResolvedValue({ user: { id: user.id } } as Awaited<ReturnType<typeof requireSession>>);
  vi.mocked(currentPackageForRequest).mockResolvedValue(pkg);
  writeTx(handle.db, (tx) => tx.insert(modelRevision).values({
    id: revisionId, modelId, contentHash: fingerprint, schemaVersion: "1.0", generatedAtMs: 1,
    coordinateSystemJson: "{}", nodeCount: 0, importedAtMs: 1, status: "current",
  }).run());
});

afterEach(() => {
  vi.resetAllMocks();
  setDbForTests(null);
  handle.close();
});

function patch(writes: unknown[], revisionFingerprint = fingerprint) {
  return PATCH(new Request(endpoint, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fingerprint: revisionFingerprint, writes }),
  }), context);
}

function get() {
  return GET(new Request(endpoint), context);
}

describe("surface appearance API", () => {
  it("preserves colour-only clients and resets each channel independently", async () => {
    const finish = { ...defaultFinish("tile"), widthM: 0.45, rotationDeg: 32 };
    const colorHex = "#772211";
    expect(await (await patch([{ surfaceId, colorHex }])).json()).toMatchObject({
      overrides: { [surfaceId]: colorHex }, finishes: {},
    });
    expect(await (await patch([{ surfaceId, finish }])).json()).toMatchObject({
      overrides: { [surfaceId]: colorHex }, finishes: { [surfaceId]: finish },
    });
    expect(await (await patch([{ surfaceId, colorHex: null }])).json()).toMatchObject({
      overrides: {}, finishes: { [surfaceId]: finish },
    });
    const row = handle.db.select().from(surfaceColorOverride).get();
    expect(row).toMatchObject({
      modelRevisionId: revisionId, useModelColor: true, colorHex: surface.defaultColor.toLowerCase(),
    });

    const newColor = "#002233";
    vi.mocked(currentPackageForRequest).mockResolvedValue({
      ...pkg,
      manifest: { ...manifest, surfaces: manifest.surfaces.map((candidate) =>
        candidate.id === surfaceId ? { ...candidate, defaultColor: newColor } : candidate) },
    });
    expect(await (await get()).json()).toEqual({
      overrides: {}, finishes: { [surfaceId]: finish }, stale: [],
    });

    expect(await (await patch([{ surfaceId, finish: null }])).json()).toMatchObject({
      overrides: {}, finishes: {},
    });
    expect(handle.db.select().from(surfaceColorOverride).get()).toBeUndefined();
  });

  it("rejects malformed or out-of-range values before applying any write", async () => {
    const bad = { ...defaultFinish("brick"), widthM: 0 };
    const result = await patch([{ surfaceId, colorHex: "#224466" }, { surfaceId, finish: bad }]);
    expect(result.status).toBe(400);
    expect(handle.db.select().from(surfaceColorOverride).get()).toBeUndefined();
  });

  it("requires a session and preserves the fingerprint gate", async () => {
    expect((await patch([{ surfaceId, finish: defaultFinish("pine") }], "old-package")).status).toBe(409);
    vi.mocked(requireSession).mockRejectedValue(new UnauthorizedError());
    expect((await get()).status).toBe(401);
    expect((await patch([{ surfaceId, finish: defaultFinish("pine") }])).status).toBe(401);
  });
});
