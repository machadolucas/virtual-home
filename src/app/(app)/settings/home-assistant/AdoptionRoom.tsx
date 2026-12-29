"use client";

import { useEffect, useState } from "react";
import { previewAdoptionRoom } from "@/server/actions/ha/adoptionRooms";
import type { adoptionRooms } from "@/server/queries/ha/adoptionRooms";
import { Button, Select } from "@/ui";
import type { PickedDevice } from "./importBatch";

export type AdoptionRoomOption = ReturnType<typeof adoptionRooms>[number];
type Check = { key: string; error?: string; blocked: Map<string, "check" | "changed"> };
type Placement = NonNullable<PickedDevice["placement"]>;

/** Only the intended room and set of device identities affect this check.
 * Changing categories or readings should neither cancel it nor issue another request. */
export function useRoomReview(accountId: string, picks: PickedDevice[], rooms: readonly AdoptionRoomOption[], active: boolean) {
  const placing = picks.filter(row => row.guided === "place");
  const [stamp, setStamp] = useState(0);
  const [checked, setChecked] = useState<Check>();
  const placement = placing.find(row => row.placement)?.placement;
  const room = rooms.find(option => option.value === placement?.value && option.reviewKey === placement.reviewKey);
  const ready = room && placing.every(row => row.placement?.reviewKey === room.reviewKey && row.placement.value === room.value);
  const key = active && ready ? JSON.stringify({
    stamp, accountId, placement,
    devices: placing.map(({ device }) => ({ deviceId: device.deviceId, deviceKey: device.reviewKey })),
  }) : "";
  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const run = async () => {
      const { accountId, placement, devices } = JSON.parse(key);
      const reply = await previewAdoptionRoom({ accountId, placement, devices }).catch(() => null);
      if (cancelled) return;
      if (reply?.ok) {
        setChecked({ key, blocked: new Map(reply.data.blocked.map(row => [row.deviceId, row.reason])) });
      } else {
        const error = reply?.error === "ha_import_changed" ? "This room changed. Refresh the list or choose another room."
          : reply?.error === "ha_link_account_changed" || reply?.error === "unauthorized" ? "Sign in with the original account to check this room."
          : "Could not check this room. Try again.";
        setChecked({ key, error, blocked: new Map() });
      }
    };
    void run();
    return () => { cancelled = true; };
  }, [key]);
  const result = checked?.key === key ? checked : undefined;
  const blocked = new Map(result?.blocked);
  for (const row of placing) if (row.roomConflict) blocked.set(row.device.deviceId, "check");
  const pending = Boolean(key && !result);
  const error = placement && !room ? "That room is no longer available. Choose a current room." : result?.error;
  return { room, pending, error, blocked, placing, retry: () => setStamp(n => n + 1),
    required: placing.length > 0 && (!ready || !!error || pending || !result) };
}

export function AdoptionRoom({ review, rooms, disabled, choose, omit, refresh, id }: {
  review: ReturnType<typeof useRoomReview>;
  rooms: readonly AdoptionRoomOption[];
  disabled: boolean;
  choose: (placement: Placement) => void;
  omit: () => void;
  refresh: () => void;
  id: string;
}) {
  const { room, placing, pending, error, blocked } = review;
  const label = `Room for ${placing.length} ${placing.length === 1 ? "device" : "devices"}`;
  return <section className="mb-3 space-y-2 rounded-md border border-line bg-surface-2 p-3 text-sm">
    <label htmlFor={id} className="block font-semibold text-ink">{label}</label>
    <Select id={id} ariaLabel={label} options={rooms} value={room?.value ?? ""} placeholder="Choose a room"
      disabled={disabled || !rooms.length} onValueChange={value => {
        const selected = rooms.find(option => option.value === value);
        if (selected) choose({ value, reviewKey: selected.reviewKey });
      }} />
    {room?.hint && <p className="font-medium">{room.label} · {room.hint}</p>}
    <p className="text-xs text-ink-2">Only for this import. Home Assistant areas and saved room matches stay as they are.</p>
    {!rooms.length && <p role="alert">No rooms available. Remove these devices or use individual setup.</p>}
    {error ? <div role="alert" className="space-y-1">
      <p>{error}</p>
      <Button size="sm" className="min-h-11 sm:min-h-9" disabled={disabled} onClick={refresh}>Refresh and check</Button>
    </div> : pending ? <p role="status">Checking for duplicates…</p>
      : blocked.size ? <>
        <p role="status">{blocked.size} {blocked.size === 1 ? "device needs" : "devices need"} a separate check. Change the room or leave those devices for later.</p>
        {blocked.size < placing.length && <Button size="sm" className="min-h-11 sm:min-h-9" disabled={disabled}
          onClick={omit}>Leave out {blocked.size}</Button>}
      </> : room && !review.required && <p role="status" className="text-accent-text">No conflicts found in {room.label}.</p>}
  </section>;
}
