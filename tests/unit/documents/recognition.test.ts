import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  account: null as string | null, installed: true,
  run: vi.fn<(binary: string, args: string[], options: object) => Promise<{ stdout: string }>>(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {}
  return { UnauthorizedError, requireSession: async () => {
    if (!runtime.account) throw new UnauthorizedError();
    return { user: { id: runtime.account } };
  } };
});
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, accessSync(file: Parameters<typeof actual.accessSync>[0], mode?: number) {
    if (typeof file !== "string" || path.basename(file) !== "document-ocr") return actual.accessSync(file, mode);
    if (!runtime.installed) throw new Error("test helper unavailable");
  } };
});
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  // Node's promisified execFile resolves with stdout/stderr. Exercise that boundary
  // without launching a process, even on a host with a real helper installed.
  return { ...actual, execFile: Object.assign(() => { throw new Error("Unexpected native call"); }, {
    [Symbol.for("nodejs.util.promisify.custom")]: runtime.run,
  }) };
});

import { POST } from "@/app/api/attachments/[id]/recognized-text/route";
import { setDbForTests, writeTx, type DbHandle } from "@/db/client";
import { attachment } from "@/db/schema";
import { loadEnv } from "@/env";
import { createPageReader } from "@/server/documents/recognition";
import { testDb } from "../../helpers/db";
import { syntheticPdf } from "../../helpers/pdf";

describe("private current-page recognition", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const member = "synthetic-member";
  let handle: DbHandle;
  let folder: string;

  beforeAll(async () => {
    handle = testDb();
    setDbForTests(handle);
    const root = loadEnv().attachDir;
    await fs.mkdir(root, { recursive: true });
    folder = await fs.mkdtemp(path.join(root, "ocr-"));
    const raster = sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } });
    const pdf = syntheticPdf(["Cover", "Second page", "Blank scan"]);
    const png = await raster.png().toBuffer();
    await fs.writeFile(path.join(folder, "scan.pdf"), pdf);
    await fs.writeFile(path.join(folder, "photo.png"), png);
    await fs.writeFile(path.join(folder, "photo.web.jpg"), await raster.jpeg().toBuffer());
    for (const [id, file, mime, bytes] of [
      ["file-1", "scan.pdf", "application/pdf", pdf],
      ["file-2", "photo.png", "image/png", png],
      ["file-3", "clip.mp4", "video/mp4", Buffer.from("synthetic clip")],
      ["file-4", "absent.pdf", "application/pdf", Buffer.from("removed fixture")],
    ] as const) {
      writeTx(handle.db, tx => tx.insert(attachment).values({
        id, kind: id === "file-2" ? "photo" : id === "file-3" ? "video" : "manual", mime,
        storagePath: path.join(path.basename(folder), file), originalFilename: `display-${file}`,
        hasWebCopy: id === "file-2", byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
        createdAtMs: 1, updatedAtMs: 1,
      }).run());
    }
  });
  beforeEach(() => {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    runtime.account = member;
    runtime.installed = true;
    runtime.run.mockReset().mockResolvedValue({ stdout: "Runbook text" });
  });
  afterEach(() => { Object.defineProperty(process, "platform", platform); });
  afterAll(async () => {
    setDbForTests(null);
    handle.close();
    await fs.rm(folder, { recursive: true, force: true });
  });

  function post(id: string, page: number | null, other: Record<string, unknown> = {}) {
    return POST(new Request(`http://localhost/api/attachments/${id}/recognized-text`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedAccountId: member, page, ...other }),
    }), { params: Promise.resolve({ id }) });
  }
  async function expectError(response: Response, status: number, error: string) {
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({ error });
  }

  it("checks the session and the expected account before returning even a previously recognized page", async () => {
    const warm = await post("file-1", 1);
    expect(warm.status).toBe(200);
    expect(await warm.json()).toEqual({ text: "Runbook text" });
    runtime.account = null;
    await expectError(await post("file-1", 1), 401, "unauthorized");
    runtime.account = "another-member";
    await expectError(await post("file-1", 1), 403, "recognition_account_changed");
    await expectError(await post("no-such-row", 1), 403, "recognition_account_changed");
    expect(runtime.run).toHaveBeenCalledTimes(1);
  });

  it("uses the registered original and the requested PDF page, or the registered web photo", async () => {
    runtime.run.mockResolvedValueOnce({ stdout: "Page two\nSecond line" }).mockResolvedValueOnce({ stdout: "" });
    const page = await post("file-1", 2);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("private, no-store");
    expect(await page.json()).toEqual({ text: "Page two\nSecond line" });
    const photo = await post("file-2", null);
    expect(photo.status).toBe(200);
    expect(await photo.json()).toEqual({ text: "" });
    expect(runtime.run.mock.calls.map(([, args]) => args)).toEqual([
      ["2", path.join(folder, "scan.pdf")], ["photo", path.join(folder, "photo.web.jpg")],
    ]);
  });

  it("requires a registered source, correct page type and supported MIME", async () => {
    await expectError(await post("unknown-id", 1), 404, "not_found");
    await expectError(await post("file-4", 1), 404, "not_found");
    await expectError(await post("file-1", null), 400, "invalid_recognition_source");
    await expectError(await post("file-2", 1), 400, "invalid_recognition_source");
    await expectError(await post("file-3", null), 400, "invalid_recognition_source");
    for (const page of [0, 1.5, 10_001]) await expectError(await post("file-1", page), 400, "invalid_request");
    await expectError(await post("file-1", 1, { file: "photo.png" }), 400, "invalid_request");
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it("returns an unavailable result on other hosts and when the helper is absent", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    await expectError(await post("file-1", 3), 503, "recognition_unavailable");
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    runtime.installed = false;
    await expectError(await post("file-1", 3), 503, "recognition_unavailable");
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it("keeps process output private on failure and permits the same page to be retried", async () => {
    runtime.run.mockRejectedValueOnce(Object.assign(new Error("synthetic subprocess diagnostic"), { code: "ENOENT" }))
      .mockRejectedValueOnce(Object.assign(new Error("synthetic page content"), { code: 3 }));
    await expectError(await post("file-1", 3), 503, "recognition_unavailable");
    const failed = await post("file-1", 3);
    expect(failed.status).toBe(422);
    expect(await failed.json()).toEqual({ error: "recognition_unreadable" });
    for (const [failure, status, code] of [
      [{ code: 5 }, 422, "recognition_text_limit"],
      [{ code: 7 }, 422, "recognition_image_limit"],
      [{ killed: true, signal: "SIGKILL" }, 504, "recognition_timeout"],
    ] as const) {
      runtime.run.mockRejectedValueOnce(Object.assign(new Error("synthetic private output"), failure));
      await expectError(await post("file-1", 3), status, code);
    }
    expect(await (await post("file-1", 3)).json()).toEqual({ text: "Runbook text" });
    expect(runtime.run).toHaveBeenCalledTimes(6);
  });
});

describe("page reader work and cache limits", () => {
  it("shares an active request for the same page and lets a different page retry after it finishes", async () => {
    const waiting = Promise.withResolvers<string>();
    const run = vi.fn(async (_file: string, page: number | null) => page === 1 ? waiting.promise : "two");
    const read = createPageReader(run);
    const first = read("A-1", "fixture", 1);
    const again = read("A-1", "fixture", 1);
    await expect(async () => read("A-2", "fixture", 2)).rejects.toMatchObject({ status: 409, code: "recognition_busy" });
    expect(run).toHaveBeenCalledTimes(1);
    waiting.resolve("one");
    await expect(Promise.all([first, again])).resolves.toEqual(["one", "one"]);
    await expect(read("A-2", "fixture", 2)).resolves.toBe("two");
    await expect(read("A-1", "fixture", 1)).resolves.toBe("one");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("rejects oversized output, caches a successful empty result and evicts old pages", async () => {
    const run = vi.fn(async () => "").mockResolvedValueOnce("x".repeat(32_001));
    const read = createPageReader(run);
    await expect(read("1", "fixture", 1)).rejects.toMatchObject({ status: 422, code: "recognition_text_limit" });
    await expect(read("1", "fixture", 1)).resolves.toBe("");
    await expect(read("1", "fixture", 1)).resolves.toBe("");
    expect(run).toHaveBeenCalledTimes(2);
    for (let page = 2; page <= 17; page++) await read(String(page), "fixture", page);
    await read("17", "fixture", 17);
    expect(run).toHaveBeenCalledTimes(18);
    await read("1", "fixture", 1);
    expect(run).toHaveBeenCalledTimes(19);
  });
});
