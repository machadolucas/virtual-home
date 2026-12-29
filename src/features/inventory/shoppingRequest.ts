import { z } from "zod";

export type OutstandingRequest = { version: string; remainingMilli: number };
export const shoppingAccountChanged = "Sign back into the account that started this entry to confirm it.";
export const countingChanged = "The unit or counting method changed. Nothing was saved. Check the new settings before entering an amount again.";

const changedRequest = z.object({
  partId: z.string(), remainingMilli: z.number().int().nonnegative(), version: z.string().nullable(),
});

/** Includes the zero-quantity case when a receipt or another shopper cleared the request. */
export function currentShoppingRequest(details: unknown, partId: string) {
  const result = changedRequest.safeParse(details);
  return result.success && result.data.partId === partId ? result.data : null;
}
