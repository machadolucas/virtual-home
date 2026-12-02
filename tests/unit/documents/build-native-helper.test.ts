import { afterEach, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildNativeExecutable } from "../../../scripts/lib/buildNativeExecutable.mjs";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "vh-ocr-build-"));
  roots.push(root);
  return path.join(root, "native", "document-ocr");
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("keeps an identical executable in place and installs changed compiler output atomically", () => {
  const binary = fixture();
  const staging: string[] = [];
  function build(text: string) {
    buildNativeExecutable(binary, (candidate: string) => {
      expect(path.basename(candidate)).toBe("document-ocr");
      expect(path.dirname(candidate)).not.toBe(path.dirname(binary));
      staging.push(path.dirname(candidate));
      writeFileSync(candidate, text, { mode: 0o755 });
    });
  }
  build("first");
  const original = statSync(binary);
  build("first");
  expect(statSync(binary).ino).toBe(original.ino);
  expect(statSync(binary).mtimeMs).toBe(original.mtimeMs);
  build("other");
  expect(statSync(binary).ino).not.toBe(original.ino);
  expect(readFileSync(binary, "utf8")).toBe("other");
  chmodSync(binary, 0o600);
  build("other");
  expect(statSync(binary).mode & 0o111).not.toBe(0);
  expect(new Set(staging).size).toBe(4);
  expect(readdirSync(path.dirname(binary))).toEqual(["document-ocr"]);
});

it("leaves a working helper in place and removes partial staging on compiler failure", () => {
  const binary = fixture();
  buildNativeExecutable(binary, (out: string) => writeFileSync(out, "good", { mode: 0o755 }));
  const original = statSync(binary);
  expect(() => buildNativeExecutable(binary, (out: string) => {
    writeFileSync(out, "partial");
    throw new Error("compiler failed");
  })).toThrow("compiler failed");
  expect(statSync(binary).ino).toBe(original.ino);
  expect(readFileSync(binary, "utf8")).toBe("good");
  expect(readdirSync(path.dirname(binary))).toEqual(["document-ocr"]);
});
