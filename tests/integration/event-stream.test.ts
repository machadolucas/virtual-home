import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { GET } from "@/app/api/events/route";
import { setDbForTests, writeTx, type DbHandle } from "@/db/client";
import { memberAccess, session } from "@/db/schema";
import { requireSession, type Session } from "@/server/auth/session";
import { getHub, setHubForTests } from "@/server/events/hub";
import { publishNow } from "@/server/events/outbox";
import { seedUser, testDb } from "../helpers/db";

vi.mock("server-only", () => ({}));
vi.mock("@/server/auth/session", () => ({ UnauthorizedError: class extends Error {}, requireSession: vi.fn() }));
let db: DbHandle;
let sessionUser: string;
const sessionId = "fixture-stream-session";
const request = () => GET(new Request("https://house.example/api/events"), {});

beforeEach(() => {
  vi.useFakeTimers();
  db = testDb();
  setDbForTests(db);
  sessionUser = seedUser(db, { name: "Viewer", username: "viewer" }).id;
  writeTx(db.db, tx => tx.insert(session).values({
    id: sessionId, token: "fixture-local-session", userId: sessionUser, expiresAt: new Date(Date.now() + 60_000),
  }).run());
  vi.mocked(requireSession).mockResolvedValue({ session: { id: sessionId }, user: { id: sessionUser } } as Session);
});
afterEach(() => {
  getHub().shutdown();
  setHubForTests(null);
  setDbForTests(null);
  db.close();
  vi.useRealTimers();
});

it("releases the hub slot immediately when the response consumer cancels", async () => {
  const res = await request();
  expect(res.status).toBe(200);
  expect(getHub().size).toBe(1);
  await res.body!.cancel();
  expect(getHub().size).toBe(0);
});

it.each(["revoked", "deactivated", "expired"] as const)("closes a live %s session before writing further household data at recheck", async reason => {
  const reader = (await request()).body!.getReader();
  await reader.read(); // retry
  await reader.read(); // hello
  if (reason === "revoked") writeTx(db.db, tx => tx.delete(session).where(eq(session.id, sessionId)).run());
  if (reason === "deactivated") writeTx(db.db, tx => tx.insert(memberAccess).values({ userId: sessionUser, isActive: false, updatedAtMs: Date.now() }).run());
  vi.setSystemTime(Date.now() + (reason === "expired" ? 60_000 : 30_000));
  publishNow(db, [{ topic: "ha.state", entityKey: "sensor.fixture", payload: { state: "on" } }]);
  getHub().tick();
  expect(await reader.read()).toMatchObject({ done: true });
  expect(getHub().size).toBe(0);
  expect((await request()).status).toBe(401);
});
