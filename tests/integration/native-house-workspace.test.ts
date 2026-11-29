import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnauthorizedError, requireSession } from "@/server/auth/session";
import { GET } from "@/app/api/house-model/workspace/route";
import { getCurrentPackage } from "@/server/house-model/package";
vi.mock("server-only", () => ({}));
vi.mock("@/server/auth/session", () => ({ UnauthorizedError: class extends Error {}, requireSession: vi.fn() }));
vi.mock("@/server/house-model/package", () => ({ getCurrentPackage: vi.fn() }));
vi.mock("@/db/client", () => ({ getDb: () => ({ db: {} }) }));
vi.mock("@/server/ha/control", () => ({ isHaConnected: () => true }));
vi.mock("@/server/ha/ventilationFeedback", () => ({
  readVentilationFeedback: () => ({ supply: "s", extract: "e", staleAfterSeconds: 120 }),
  ventilationEntities: () => [{ registryId: "s", entityId: "sensor.one" }, { registryId: "e", entityId: "sensor.two" }],
}));
vi.mock("@/server/ha/stateCache", () => ({ readSnapshot: () => [
  { entityId: "sensor.one", state: "0", attributes: { unit_of_measurement: "%" }, observedAtMs: Date.now(), lastReportedMs: Date.now() - 5000, lastUpdatedMs: Date.now() - 60000 },
  { entityId: "sensor.two", state: "73", attributes: { unit_of_measurement: "%" }, observedAtMs: Date.now(), lastUpdatedMs: Date.now() },
] }));
const request = () => GET(new Request("https://house.example/api/house-model/workspace"), {});
describe("native house discovery", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());
  it("requires a session before reading the private package", async () => {
    vi.mocked(requireSession).mockRejectedValueOnce(new UnauthorizedError());
    expect((await request()).status).toBe(401);
    expect(getCurrentPackage).not.toHaveBeenCalled();
  });
  it("returns the current model identity and distinct observed channels", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    vi.mocked(requireSession).mockResolvedValueOnce({ user: { id: "fixture-member" } } as Awaited<ReturnType<typeof requireSession>>);
    vi.mocked(getCurrentPackage).mockResolvedValueOnce({ modelId: "fixture", fingerprint: "0123456789abcdef" } as NonNullable<Awaited<ReturnType<typeof getCurrentPackage>>>);
    const res = await request();
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(await res.json()).toEqual({ accountId: "fixture-member", modelId: "fixture", fingerprint: "0123456789abcdef",
      fans: { supply: { status: "stopped", percentage: 0, readingAgeMs: 5000 },
        extract: { status: "live", percentage: 73, readingAgeMs: 0 } } });
  });
});
