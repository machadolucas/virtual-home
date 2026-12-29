import { expect, it } from "vitest";
import { instructionKey, parseInstructionSource, procedureHref } from "@/features/maintenance/instructionSource";

it("keeps a library link and both equipment drafts distinct through a version review", () => {
  expect(instructionKey("v1", [])).toBe("v1");
  expect(parseInstructionSource("v1")).toEqual({ versionId: "v1" });
  expect(procedureHref("clean")).toBe("/procedures/clean");
  for (const id of ["east-a", "west_b"]) {
    const history = new URL(procedureHref("clean", "v2", [id]), "https://example.test");
    expect(history.searchParams.get("version")).toBe("v2");
    const key = instructionKey("v2", history.searchParams.getAll("fromEquipment"));
    expect(key).toBe(`v2:${id}`);
    expect(parseInstructionSource(key)).toEqual({ versionId: "v2", fromEquipmentId: id });
  }
});

it("never falls back to choosing a different unit for a malformed equipment link", () => {
  for (const origins of [[""], ["a", "a"], ["a", "b"], ["a:b"], [" "], ["a".repeat(65)]]) {
    const url = new URL(procedureHref("clean", undefined, origins), "https://example.test");
    expect(instructionKey("v2", url.searchParams.getAll("fromEquipment"))).toBe("");
    expect(instructionKey("v2", origins)).toBe("");
  }
  for (const key of ["", "v:", ":east", "v:a:b", "v:a:", "v:wrong address", "v:" + "a".repeat(65)]) {
    expect(parseInstructionSource(key)).toBeNull();
  }
});
