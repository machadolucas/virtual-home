import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = path.join(root, "dist", process.argv.includes("--e2e") ? "native-e2e" : "native");
const binary = path.join(dir, "document-ocr");
if (process.platform !== "darwin") process.exit(0);
if (spawnSync("/usr/bin/xcode-select", ["--print-path"], { stdio: "ignore" }).status !== 0) {
  console.info("Local document text recognition requires Apple Command Line Tools.");
  process.exit(0);
}
mkdirSync(dir, { recursive: true });
const staging = binary + "." + process.pid;
try {
  const compile = spawnSync("/usr/bin/xcrun", [
    "clang", "-fobjc-arc", "-Wall", "-O2",
    "-framework", "Foundation", "-framework", "CoreGraphics", "-framework", "ImageIO", "-framework", "Vision",
    path.join(root, "scripts/native/document-ocr.m"), "-o", staging,
  ], { stdio: "inherit" });
  if (compile.error) throw compile.error;
  if (compile.status !== 0) throw new Error("Could not build the local document recognition helper.");
  renameSync(staging, binary);
} finally {
  rmSync(staging, { force: true });
}
