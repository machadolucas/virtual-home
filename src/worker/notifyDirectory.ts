import type { Db } from "@/db/client";
import type { Clock } from "@/domain/time";
import { PHONE_REFRESH_MS, storePhoneServices } from "@/server/ha/notifyDirectory";
import type { HaSocket, HaStatus } from "./ha/socket";

/** Optional read, independent of registry startup, subscriptions and the notification queue. */
export function watchPhoneServices(db: Db, socket: HaSocket, clock: Clock) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  async function refresh(current: number) {
    const raw = await socket.send({ type: "get_services" }).catch(() => null);
    if (current !== generation) return;
    try {
      storePhoneServices(db, raw, clock.now());
    } catch {
      // No raw service data in logs. The last good result expires even if the write failed.
    }
    timer = setTimeout(() => void refresh(current), PHONE_REFRESH_MS);
    timer.unref();
  }
  function change({ state }: HaStatus) {
    cancel();
    if (state === "subscribed") void refresh(generation);
  }
  function cancel() {
    generation++;
    if (timer) clearTimeout(timer);
    timer = null;
  }
  socket.on("state", change);
  return () => {
    cancel();
    socket.off("state", change);
  };
}
