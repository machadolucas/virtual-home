import { describe, expect, it, vi } from "vitest";
import { registerEditorActions, registerEditSwitchPrompt, type EditSwitchChoice } from "@/house/components/edit/confirmSwitch";
import { requestModelFixNavigation } from "@/house/components/modelFixNavigation";
import type { HouseRuntime } from "@/house/runtime";

function withDraft(choice: EditSwitchChoice, saved: boolean) {
  const state = { editorSaving: false, furnishingsEditing: false, routeDraft: {}, editing: null, announce: vi.fn() };
  const runtime = { store: { getState: () => state } } as unknown as HouseRuntime;
  const save = vi.fn(async () => saved);
  const discard = vi.fn();
  registerEditorActions(runtime, "route", { save, discard });
  registerEditSwitchPrompt(runtime, async () => choice);
  return { runtime, state, save, discard };
}

describe("model-fix navigation", () => {
  it.each(["keep", "save"] as const)("returns to the same review after %s keeps the draft open", async (choice) => {
    const { runtime, save, discard } = withDraft(choice, false);
    const open = vi.fn();
    expect(await requestModelFixNavigation(runtime, open)).toEqual({ kind: "kept" });
    expect(open).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(choice === "save" ? 1 : 0);
  });

  it("reports a target disappearing during the prompt without marking the editor save as failed", async () => {
    const { runtime, save, state } = withDraft("save", true);
    const missing = new Error("Recorded route no longer available");
    const open = vi.fn(() => { throw missing; });
    expect(await requestModelFixNavigation(runtime, open)).toEqual({ kind: "failed", error: missing });
    expect(save).toHaveBeenCalledOnce();
    expect(state.announce).not.toHaveBeenCalled();
  });

  it("allows the current target to open after the user explicitly discards the draft", async () => {
    const { runtime, discard } = withDraft("discard", false);
    const open = vi.fn();
    expect(await requestModelFixNavigation(runtime, open)).toEqual({ kind: "opened" });
    expect(discard).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
  });
});
