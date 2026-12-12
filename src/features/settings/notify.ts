/** Service names are addresses. A device label is a display hint, never a routing decision. */
/** `notify.` + lowercase letters, digits and underscores. HA's own constraint. */
export const NOTIFY_SERVICE_PATTERN = /^notify\.[a-z0-9_]+$/;

export const MOBILE_SERVICE_PATTERN = /^notify\.mobile_app_[a-z0-9_]+$/;

export function isNotifyService(value: string): boolean {
  return NOTIFY_SERVICE_PATTERN.test(value);
}

/**
 * HA's `slugify`: lowercase, non-alphanumerics to underscores, collapsed, trimmed.
 *
 * Note what this does *not* do: it does not transliterate. HA slugifies "Marja-Helena's iPhone" to
 * `marja_helena_s_iphone`, and a device named only with non-ASCII characters slugifies to an empty
 * string — in which case we produce no candidate rather than a wrong one.
 */
export function slugifyDeviceName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_{2,}/g, "_");
}

/** A device the `mobile_app` integration registered, as the registry cache holds it. */
export interface MobileAppDevice {
  deviceId: string;
  /** `name_by_user` when the household renamed it, else `name`. */
  displayName: string;
  model: string | null;
}

/** Always start from actual registered services when available. A device name can suggest
 * a display label. Do not select a phone or invent a mobile action identity from an address. */
export function phoneChoices(devices: readonly MobileAppDevice[], services: readonly string[], claimed: readonly string[]) {
  const hints = new Map<string, MobileAppDevice | null>();
  for (const device of devices) {
    const key = `notify.mobile_app_${slugifyDeviceName(device.displayName)}`;
    hints.set(key, hints.has(key) ? null : device);
  }
  return services.filter(service => !claimed.includes(service)).map(notifyService => {
    const hint = hints.get(notifyService);
    const label = notifyService.slice("notify.mobile_app_".length).split("_").filter(Boolean)
      .map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
    return {
      notifyService, label: (hint?.displayName || label || notifyService).slice(0, 120),
      haDeviceName: hint?.displayName ?? null, model: hint?.model ?? null,
    };
  });
}
