import type { HouseRuntime } from "../runtime";
import { requestEditSwitch } from "./edit/confirmSwitch";

type NavigationOutcome = { kind: "opened" } | { kind: "kept" } | { kind: "failed"; error: unknown };

/** Separate refusal to leave the editor from a failure to open the requested fix target. */
export async function requestModelFixNavigation(
  runtime: HouseRuntime,
  openTarget: () => void | Promise<void>,
): Promise<NavigationOutcome> {
  const outcome: { failure?: { error: unknown } } = {};
  try {
    const allowed = await requestEditSwitch(runtime, async () => {
      try {
        await openTarget();
      } catch (error) {
        outcome.failure = { error };
      }
    });
    if (outcome.failure) return { kind: "failed", error: outcome.failure.error };
    return { kind: allowed ? "opened" : "kept" };
  } catch (error) {
    return { kind: "failed", error };
  }
}
