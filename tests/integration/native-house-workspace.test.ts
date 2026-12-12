import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnauthorizedError, requireSession } from "@/server/auth/session";
import { GET as infrastructure } from "@/app/api/house-model/[modelId]/infrastructure/route";
import { GET } from "@/app/api/house-model/workspace/route";
import { readSnapshot } from "@/server/ha/stateCache";
import { getCurrentPackage } from "@/server/house-model/package";
vi.mock("server-only", () => ({}));
vi.mock("@/server/auth/session", () => ({ UnauthorizedError: class extends Error {}, requireSession: vi.fn() }));
vi.mock("@/server/house-model/package", () => ({ getCurrentPackage: vi.fn() }));
vi.mock("@/server/queries/infrastructure/snapshot", () => ({ infrastructureSnapshot: () => ({ infrastructureRevision: "routes-fixture", routes: [{ name: "private" }] }) }));
vi.mock("@/server/queries/placementSnapshot", () => ({ placementSnapshot: () => ({ placementsRevision: "snapshot-fixture", placements: [{ name: "private" }] }) }));
vi.mock("@/db/client", () => ({ getDb: () => ({ db: {} }) }));
vi.mock("@/server/ha/control", () => ({ isHaConnected: () => true }));
vi.mock("@/server/ha/ventilationFeedback", () => ({
  readVentilationFeedback: () => ({ supply: "s", extract: "e", staleAfterSeconds: 120 }),
  ventilationEntities: () => [{ registryId: "s", entityId: "sensor.one" }, { registryId: "e", entityId: "sensor.two" }],
}));
vi.mock("@/server/ha/stateCache", () => ({ readSnapshot: vi.fn(() => [
  { entityId: "sensor.one", registryId: "s", state: "0", attributes: { unit_of_measurement: "%" }, observedAtMs: Date.now(), lastReportedMs: Date.now() - 5000, lastUpdatedMs: Date.now() - 60000 },
  { entityId: "sensor.two", registryId: "e", state: "73", attributes: { unit_of_measurement: "%" }, observedAtMs: Date.now(), lastUpdatedMs: Date.now() },
]) }));
const request = () => GET(new Request("https://house.example/api/house-model/workspace"), {});
describe("native house discovery", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());
  it("requires a session for the combined private infrastructure snapshot", async () => {
    vi.mocked(requireSession).mockRejectedValueOnce(new UnauthorizedError());
    const res = await infrastructure(new Request("https://house.example/infrastructure"), { params: Promise.resolve({ modelId: "fixture" }) });
    expect(res.status).toBe(401);
    expect(getCurrentPackage).not.toHaveBeenCalled();
  });
  it("requires a session before reading the private package", async () => {
    vi.mocked(requireSession).mockRejectedValueOnce(new UnauthorizedError());
    expect((await request()).status).toBe(401);
    expect(getCurrentPackage).not.toHaveBeenCalled();
  });
  it("returns the current model identity and distinct observed channels", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    vi.mocked(requireSession).mockResolvedValueOnce({ user: { id: "fixture-member", name: "Fixture Member" } } as Awaited<ReturnType<typeof requireSession>>);
    vi.mocked(getCurrentPackage).mockResolvedValueOnce({ modelId: "fixture", fingerprint: "0123456789abcdef" } as NonNullable<Awaited<ReturnType<typeof getCurrentPackage>>>);
    const res = await request();
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(await res.json()).toEqual({ infrastructureRevision: "routes-fixture", placementsRevision: "snapshot-fixture", accountId: "fixture-member", accountLabel: "Fixture Member", modelId: "fixture", fingerprint: "0123456789abcdef",
      fans: { supply: { status: "stopped", percentage: 0, readingAgeMs: 5000 },
        extract: { status: "live", percentage: 73, readingAgeMs: 0 } } });
  });
  it("keeps extract live if a different device previously used the supply sensor name", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    vi.mocked(requireSession).mockResolvedValueOnce({ user: { id: "fixture-member", name: "Fixture Member" } } as Awaited<ReturnType<typeof requireSession>>);
    const cached = { attributes: { unit_of_measurement: "%" }, lastUpdatedMs: 1_000_000,
      lastChangedMs: 1_000_000, lastReportedMs: 1_000_000, observedAtMs: 1_000_000 };
    vi.mocked(readSnapshot).mockReturnValueOnce([
      { ...cached, entityId: "sensor.one", registryId: "retired", state: "88" },
      { ...cached, entityId: "sensor.two", registryId: "e", state: "42" },
    ]);
    expect((await (await request()).json()).fans).toEqual({
      supply: { status: "unavailable", readingAgeMs: null },
      extract: { status: "live", percentage: 42, readingAgeMs: 0 },
    });
  });
});
