/** Whole-device discovery includes equipment states, never settings, text inputs, or commands.
 * Lights and switches have separate controls in Connections and also supply state in House. */
export const measurementDomains = [
  "sensor", "binary_sensor", "climate", "weather", "fan", "cover", "vacuum", "media_player",
  "humidifier", "water_heater", "device_tracker", "valve", "lock", "sun",
];
export const houseReadingDomains = [...measurementDomains, "light", "switch"];

export function readableEntityName(name: string | null, address: string): string {
  if (name?.trim() && name !== address) return name;
  const words = address.slice(address.indexOf(".") + 1).replace(/_+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : address;
}
