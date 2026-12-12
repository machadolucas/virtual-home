/** Evidence shown before a member explicitly chooses a new Home Assistant identity. */
export type RepairEvidence = "integration" | "address" | "reading" | "device" | "identifier" | "search";

export const repairEvidenceText: Record<RepairEvidence, string> = {
  integration: "Same integration identifier and entity type. Check the replacement entry before linking.",
  address: "Uses the previous entity address. Home Assistant can reuse that address for different hardware.",
  reading: "Same registered device, with the right measurement and unit for this link.",
  device: "Same registered device and entity type. Check which function this equipment should use.",
  identifier: "Shares a device identifier or connection with the previous device. Check the physical unit before linking.",
  search: "Found by your search. Check that this is the intended replacement.",
};
