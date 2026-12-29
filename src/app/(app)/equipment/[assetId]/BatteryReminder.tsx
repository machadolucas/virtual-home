"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Bell } from "lucide-react";
import { useAction } from "@/features/settings/actionClient";
import { startEquipmentReminder } from "@/server/actions/ha/equipmentReminder";
import { Button, Dialog } from "@/ui";

interface Reminder {
  expectedAccountId: string;
  assetId: string;
  assetName: string;
  deviceId: string;
  registryId: string;
  low: number;
  clear: number;
  sustain: number;
  recovery: number;
}

export function BatteryReminder({ review, address }: { review: Reminder; address: string }) {
  const router = useRouter();
  const [choice, setChoice] = useState<{ review: Reminder; address: string } | null>(null);
  const call = useAction(startEquipmentReminder, {
    messages: {
      ha_link_account_changed: "Sign back in with the account that opened this equipment.",
      reminder_changed: "The reading, its equipment or the reminder settings changed. Refresh to see the current rule.",
      reminder_open_work: "A battery alert or task is still open. Check the existing work first.",
    },
    successTitle: "Battery reminder on",
    showErrorToast: false,
    onSuccess: () => { setChoice(null); router.refresh(); },
  });
  const selected = choice?.review;
  return <Dialog open={Boolean(choice)} title="Set battery reminder"
    onOpenChange={next => {
      if (call.pending) return;
      call.reset();
      setChoice(next ? { review, address } : null);
    }}
    trigger={<Button size="sm" className="min-h-11 md:min-h-9" icon={<Bell aria-hidden="true" />}>
      Set battery reminder
    </Button>}
    footer={<>
      <Button variant="ghost" disabled={call.pending} onClick={() => setChoice(null)}>Cancel</Button>
      {call.error ? (
        <Button onClick={() => { setChoice(null); router.refresh(); }}>Refresh equipment</Button>
      ) : (
        <Button loading={call.pending} onClick={() => selected && call.run(selected)}>Turn on reminder</Button>
      )}
    </>}>
    {selected && <div className="space-y-3 text-sm leading-6 [overflow-wrap:anywhere]">
      <div>
        <p className="font-semibold">{selected.assetName}</p>
        <p className="text-xs text-ink-2">{choice?.address}</p>
      </div>
      <p>Open a shared battery replacement task at or below <strong>{selected.low}%</strong> for {selected.sustain} min.
        Clear the alert at or above <strong>{selected.clear}%</strong> for {selected.recovery} min.
        The task stays open until someone handles it.</p>
      <p className="text-ink-2">This uses the household defaults and follows this reading if it moves to different equipment.</p>
      {call.error && <p role="alert" className="text-overdue">{call.error}</p>}
    </div>}
  </Dialog>;
}
