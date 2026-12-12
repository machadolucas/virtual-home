// Preserve punctuation and internal spacing. Even a small model suffix can distinguish two products.
export function productIdentifier(value: string | null) {
  const text = value?.trim().toLowerCase();
  if (!text || !/[\p{L}\p{N}]/u.test(text)) return null;
  const label = text.replace(/[^\p{L}\p{N}]/gu, "");
  return /^(unknown|unknownmodel|unknownmanufacturer|none|nil|null|undefined|na|notapplicable|notavailable|unspecified|other|generic|default|model|manufacturer|tbd|tuntematon|eitietoa|0+)$/.test(label) ? null : text;
}

export function productKey(make: string | null, model: string | null): string | null {
  const maker = productIdentifier(make);
  const variant = productIdentifier(model);
  return maker && variant ? JSON.stringify([maker, variant]) : null;
}
