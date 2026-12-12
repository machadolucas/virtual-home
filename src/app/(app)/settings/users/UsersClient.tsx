"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { BellOff, BellRing, Plus, Trash2 } from "lucide-react";
import { Avatar, Badge, Button, Dialog, Field, IconButton, Input, Select } from "@/ui";
import { MOBILE_SERVICE_PATTERN } from "@/features/settings/notify";
import { useAction } from "@/features/settings/actionClient";
import {
  addNotifyDevice,
  removeNotifyDevice,
  setNotifyDeviceActive,
  updateDisplayColor,
} from "@/server/actions/settings/household";

export interface NotifyCandidateView {
  notifyService: string;
  label: string;
  haDeviceName: string | null;
  model: string | null;
}

/**
 * The display-colour editor.
 *
 * A colour is the only profile field a browser may change, because it is the only one that grants
 * nothing: it tints avatars and attribution chips, and a bad value is rejected before it reaches
 * CSS. Names, usernames and passwords all need machine access (`pnpm vh-admin`).
 */
export function ColorEditor({
  userId,
  userName,
  color,
}: {
  userId: string;
  userName: string;
  color: string | null;
}) {
  const router = useRouter();
  const [value, setValue] = useState(color ?? "#2f5fd0");

  const call = useAction(updateDisplayColor, {
    successTitle: "Colour saved",
    onSuccess: () => router.refresh(),
  });

  return (
    <div className="flex flex-wrap items-end gap-3">
      <Field
        label={`Display colour for ${userName}`}
        help="Shown at about a fifth of its strength behind ink-coloured initials, so any hue stays readable."
        className="min-w-52"
      >
        {({ id, describedBy }) => (
          <div className="flex items-center gap-2">
            <input
              id={id}
              type="color"
              aria-describedby={describedBy}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              className="h-11 w-14 shrink-0 cursor-pointer rounded-sm border border-line-strong bg-surface-2 p-1"
            />
            <Input
              value={value}
              onChange={(event) => setValue(event.target.value.toLowerCase())}
              aria-label={`Display colour for ${userName} as a hex value`}
              className="w-28 font-mono"
              maxLength={7}
            />
            <Avatar name={userName} color={value} size="md" labelled />
          </div>
        )}
      </Field>
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          loading={call.pending}
          disabled={!/^#[0-9a-f]{6}$/.test(value)}
          onClick={() => call.run({ userId, displayColor: value })}
        >
          Save colour
        </Button>
        {color === null ? null : (
          <Button
            size="sm"
            variant="ghost"
            disabled={call.pending}
            onClick={() => call.run({ userId, displayColor: null })}
          >
            Use the default
          </Button>
        )}
      </div>
      {call.error === null ? null : (
        <p role="alert" className="w-full text-sm font-medium text-overdue">
          {call.error}
        </p>
      )}
    </div>
  );
}

type PhonePicker = {
  userId: string;
  userName: string;
  ownerId: string;
  candidates: readonly NotifyCandidateView[];
  checked: boolean;
};

type Device = {
  id: string;
  label: string;
  notifyService: string;
  haDeviceName: string | null;
  isActive: boolean;
};

export function AddDeviceDialog({
  userId, userName, candidates, checked, ownerId, replace,
}: PhonePicker & { replace?: Device }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState("");
  const [label, setLabel] = useState("");
  const [manualService, setManualService] = useState("");
  const call = useAction(addNotifyDevice, {
    successTitle: replace ? "Reminder phone updated" : "Reminder phone added",
    showErrorToast: false,
    messages: {
      notify_directory_changed: "The phone list changed or is out of date. Refresh the list and choose again.",
      notify_sending: "A reminder is being sent. Try again in a moment.",
    },
    onSuccess: () => {
      window.dispatchEvent(new Event("vh:notifications"));
      setOpen(false);
      router.refresh();
    },
  });
  const selected = candidates.find(phone => phone.notifyService === choice);
  const service = checked ? selected?.notifyService ?? "" : manualService;
  const valid = MOBILE_SERVICE_PATTERN.test(service) &&
    label.trim().length > 0 && (checked || !replace);
  const title = replace ? `Reconnect reminders for ${userName}` : `Add a device for ${userName}`;
  return (
    <Dialog open={open} onOpenChange={next => {
      if (call.pending) return;
      if (next) {
        setChoice("");
        setLabel("");
        setManualService("");
        call.reset();
      }
      setOpen(next);
    }}
      trigger={<Button variant="secondary" size="sm" aria-label={title} icon={replace ? undefined : <Plus aria-hidden="true" />}>
        {replace ? "Reconnect phone" : "Add a device"}
      </Button>}
      title={title}
      description={replace ? `Choose the phone that belongs to ${userName}. ${replace.isActive ? "Future reminders will go there." : "Reminders will stay muted."}` :
        "Choose the phone that should receive this person’s reminders. Each phone can belong to one person."}
      footer={<>
        <Button variant="ghost" onClick={() => setOpen(false)} disabled={call.pending}>Cancel</Button>
        <Button loading={call.pending} disabled={!valid} onClick={() => call.run({
          userId, label, notifyService: service, expectedOwner: ownerId, checked,
          replace: replace ? { id: replace.id, active: replace.isActive, service: replace.notifyService } : undefined,
        })}>{replace ? "Use this phone" : "Add phone"}</Button>
      </>}
    >
      <div className="flex flex-col gap-4">
        {replace && <div className="rounded-lg border border-line bg-surface-2 p-3 text-sm">
          <div className="font-medium">Previous phone · {replace.label}</div>
          <div className="break-all font-mono text-xs text-ink-2">{replace.notifyService}</div>
        </div>}
        {checked && candidates.length > 0 ? <Field label="Phone in Home Assistant" required
          help="Only mobile services still available and unassigned are listed. Check who owns the phone before saving.">
          {({ id, describedBy }) => <Select id={id} describedBy={describedBy} value={choice}
            placeholder="Choose a phone" onValueChange={value => {
              setChoice(value);
              setLabel(candidates.find(phone => phone.notifyService === value)?.label ?? "");
            }}
            options={candidates.map(entry => ({
              value: entry.notifyService,
              label: entry.label,
              hint: [entry.notifyService, entry.model].filter(Boolean).join(" · "),
            }))} />}
        </Field> : checked || replace ? (
          <p className="text-sm">No available phones. Connect the phone with the Home Assistant companion app and refresh this list after the next check.</p>
        ) : (
          <Field label="Phone service" required
            error={manualService && !MOBILE_SERVICE_PATTERN.test(manualService) ? "Use the full mobile service, such as notify.mobile_app_my_phone." : undefined}
            help="Home Assistant’s list is unavailable. To continue offline, paste the exact mobile service from Home Assistant.">
            {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy}
              value={manualService} maxLength={255} placeholder="notify.mobile_app_…"
              onChange={event => setManualService(event.target.value.trim().toLowerCase())} />}
          </Field>
        )}
        {selected && <p className="break-all font-mono text-xs text-ink-2">{service}</p>}
        {(selected || (!checked && !replace)) && <Field label="Phone label" required>
          {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} value={label}
            onChange={event => setLabel(event.target.value)} maxLength={120} />}
        </Field>}
        <p className="text-xs leading-5 text-ink-2">No test notification will be sent.</p>
        {call.error && <p role="alert" className="text-sm font-medium text-overdue">{call.error}</p>}
        {(call.error || !checked || !candidates.length) && <Button variant="secondary" onClick={() => {
          setChoice(""); setLabel(""); setManualService(""); call.reset(); router.refresh();
        }}>Refresh list</Button>}
      </div>
    </Dialog>
  );
}

export function DeviceRow({ device, picker, missing }: {
  device: Device;
  picker: PhonePicker | null;
  missing: boolean;
}) {
  const router = useRouter();
  const toggle = useAction(setNotifyDeviceActive, {
    onSuccess: () => {
      window.dispatchEvent(new Event("vh:notifications"));
      router.refresh();
    },
  });

  return (
    <li id={`phone-${device.id}`} className="flex scroll-mt-6 flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
      <span className="text-sm font-medium text-ink">{device.label}</span>
      <span className="break-all font-mono text-xs text-ink-3">{device.notifyService}</span>
      {device.isActive ? null : <Badge tone="neutral" size="sm">Muted</Badge>}
      <span className="ml-auto flex items-center gap-1">
        <IconButton
          label={device.isActive ? `Mute ${device.label}` : `Unmute ${device.label}`}
          variant="ghost"
          size="sm"
          loading={toggle.pending}
          icon={
            device.isActive ? <BellRing aria-hidden="true" /> : <BellOff aria-hidden="true" />
          }
          onClick={() => toggle.run({ deviceId: device.id, isActive: !device.isActive })}
        />
        <RemoveDevice deviceId={device.id} label={device.label} service={device.notifyService} />
      </span>
      {picker && missing && <div className="mt-1 flex w-full flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface-2 p-3">
        <div className="max-w-prose text-sm">
          <p className="font-medium">Home Assistant no longer lists this phone</p>
          <p className="text-ink-2">Choose the phone {picker.userName} uses now.</p>
        </div>
        <AddDeviceDialog {...picker} replace={device} />
      </div>}
      {picker && !picker.checked && <span className="w-full text-xs text-ink-2">Couldn’t check phone availability. Try again when Home Assistant reconnects.</span>}
    </li>
  );
}

/**
 * Removing a notify device, behind a confirmation.
 *
 * It was one unguarded tap, next to the mute button, on a row with no undo — and what it does is
 * not obvious from the icon: every reminder for that person stops arriving on that phone, silently,
 * with nothing on any screen afterwards to say why. Muting is the reversible thing and is one tap
 * away; this one asks first and names both the device and the consequence.
 */
function RemoveDevice({
  deviceId,
  label,
  service,
}: {
  deviceId: string;
  label: string;
  service: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const call = useAction(removeNotifyDevice, {
    successTitle: "Device removed",
    onSuccess: () => {
      setOpen(false);
      router.refresh();
    },
  });

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      trigger={
        <IconButton
          label={`Remove ${label}`}
          variant="ghost"
          size="sm"
          icon={<Trash2 aria-hidden="true" />}
        />
      }
      title={`Remove ${label}?`}
      description="This phone stops receiving reminders immediately."
      footer={
        <>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={call.pending}>
            Cancel
          </Button>
          <Button variant="danger" loading={call.pending} onClick={() => call.run({ deviceId })}>
            Remove it
          </Button>
        </>
      }
    >
      <p className="text-sm leading-6 text-ink-2">
        Every reminder that would have gone to{" "}
        <span className="font-mono text-xs">{service}</span> stops, and nothing on any screen will
        say afterwards that a notification was not sent. If this is temporary, mute it instead —
        that keeps the registration and can be undone in one tap.
      </p>
      {call.error === null ? null : (
        <p role="alert" className="mt-3 text-sm font-medium text-overdue">
          {call.error}
        </p>
      )}
    </Dialog>
  );
}
