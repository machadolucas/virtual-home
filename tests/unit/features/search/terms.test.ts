import { describe, expect, it } from "vitest";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";

describe("combined list search", () => {
  const rows = [
    { name: "Shut-off", location: "Säuna", category: "Plumbing" },
    { name: "Switch", location: "Säuna", category: "Electrical" },
    { name: "Inlet", location: "Kitchen", category: "Plumbing" },
  ];
  const names = (query: string) => rows
    .filter((row) => matchesSearchTerms(searchTerms(query), [row.name, row.location, row.category]))
    .map(({ name }) => name);

  it("finds the intersection of location and category in either order", () => {
    expect(names("  sauna Plumbing  ")).toEqual(["Shut-off"]);
    expect(names("PLUMBING   Sauna")).toEqual(["Shut-off"]);
    expect(names("sauna")).toEqual(["Shut-off", "Switch"]);
    expect(names("plumbing")).toEqual(["Shut-off", "Inlet"]);
    expect(names("sauna plumbing bathroom")).toEqual([]);
  });

  it("matches an empty query and handles missing fields", () => {
    expect(matchesSearchTerms(searchTerms(" "), [null])).toBe(true);
    expect(matchesSearchTerms(searchTerms("model-12"), [null, "MODEL-120"])).toBe(true);
    expect(matchesSearchTerms(searchTerms("sauna"), [null, "Kitchen"])).toBe(false);
  });
});
