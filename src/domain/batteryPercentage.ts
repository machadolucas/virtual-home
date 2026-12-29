type BatteryPercentage =
  | { valid: true; value: number }
  | { valid: false; reason: "non_numeric" | "out_of_range" };

/** HA supplies the unit separately. Only a complete decimal state can represent a percentage. */
export function parseBatteryPercentage(raw: string): BatteryPercentage {
  const text = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) {
    return { valid: false, reason: "non_numeric" };
  }
  const value = Number(text);
  if (!Number.isFinite(value)) return { valid: false, reason: "non_numeric" };
  if (value < 0 || value > 100) return { valid: false, reason: "out_of_range" };
  return { valid: true, value };
}
