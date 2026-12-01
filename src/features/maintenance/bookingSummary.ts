import type { BookingStatus } from "@/db/schema";
import type { LocalDate } from "@/domain/time";
import { formatDate } from "./dueDate";

export const BOOKING_STATUS_PREFIX: Record<BookingStatus, string> = {
  requested: "Request sent to",
  confirmed: "Appointment agreed with",
  rescheduled: "Appointment rescheduled with",
  attended: "Visit recorded for",
  no_show: "Missed appointment with",
  cancelled: "Cancelled appointment with",
};

export function bookingDateText(status: BookingStatus, date: LocalDate | null): string | null {
  if (date === null) return status === "requested" ? "waiting for a date" : null;
  return status === "requested" ? `Proposed date ${formatDate(date)}` : formatDate(date);
}
