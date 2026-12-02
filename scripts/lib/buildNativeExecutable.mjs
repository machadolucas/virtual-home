import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";

/** Compile on this volume, then install only when the executable actually changed. */
export function buildNativeExecutable(binary, compile) {
  const dir = path.dirname(binary);
  const name = path.basename(binary);
  mkdirSync(dir, { recursive: true });
  const stage = mkdtempSync(path.join(dir, `.${name}-`));
  try {
    // Apple's linker uses the output basename in the ad-hoc signing identifier.
    const candidate = path.join(stage, name);
    compile(candidate);
    accessSync(candidate, constants.X_OK);
    const built = statSync(candidate);
    const installed = lstatSync(binary, { throwIfNoEntry: false });
    if (installed?.isFile() && installed.mode === built.mode && installed.size === built.size &&
        readFileSync(binary).equals(readFileSync(candidate))) return;
    renameSync(candidate, binary);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
