/** A task or schedule started from a shared procedure belongs to its own
 * draft per originating unit. Only the server can verify the actual filing. */
const identifier = /^[a-zA-Z0-9_-]{1,64}$/;

export function parseInstructionSource(value: string) {
  const [versionId, fromEquipmentId, extra] = value.split(":");
  if (!versionId || !identifier.test(versionId) || extra !== undefined ||
      (fromEquipmentId !== undefined && !identifier.test(fromEquipmentId))) return null;
  return { versionId, fromEquipmentId };
}

export function instructionKey(versionId: string, origins: readonly string[]) {
  const origin = origins[0];
  if (!identifier.test(versionId)) return "";
  if (!origins.length) return versionId;
  return origins.length === 1 && origin && identifier.test(origin) ? `${versionId}:${origin}` : "";
}

export function procedureHref(id: string, version?: string, origins: readonly string[] = []) {
  const query = new URLSearchParams();
  if (version) query.set("version", version);
  // Preserve even a malformed origin on a history round-trip. Treating it as
  // absent could silently pick the only other unit still linked to a manual.
  if (origins.length) query.set("fromEquipment", origins.length === 1 && origins[0] &&
    identifier.test(origins[0]) ? origins[0] : "");
  return `/procedures/${encodeURIComponent(id)}${query.size ? "?" + query : ""}` as const;
}
