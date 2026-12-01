import { z } from "zod";
import type { BookingStatus } from "@/db/schema/maintenance";
import { BOOKING_STATUS_PREFIX } from "./bookingSummary";

/** The version and editable values returned together when another member has changed a visit. */
const bookingReview = z.object({
  updatedAtMs: z.number().int().nonnegative(),
  status: z.custom<BookingStatus>(value => typeof value === "string" && Object.hasOwn(BOOKING_STATUS_PREFIX, value)),
  date: z.string(),
  start: z.string(),
  end: z.string(),
  providerId: z.string(),
  providerName: z.string(),
  contact: z.string(),
  note: z.string(),
  reference: z.string(),
});
export const bookingConflict = z.object({ latest: bookingReview });
export type BookingReview = z.infer<typeof bookingReview>;
