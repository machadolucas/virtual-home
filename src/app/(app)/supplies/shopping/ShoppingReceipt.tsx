"use client";

import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import { Button } from "@/ui";
import { PurchaseDialog, type PurchaseDialogProps, type ShoppingArrival } from "../PurchaseDialog";

type ReceiptLine = Pick<PurchaseDialogProps, "partId" | "partName" | "unit" | "isKit" | "trackingMode" | "tracksLots" | "lots" | "request"> & {
  arrival: ShoppingArrival;
};

type ReceiptDraft = ReceiptLine & Pick<PurchaseDialogProps, "today" | "storagePlaces" | "accountId">;

type ReceiptEntry = {
  start: (line: ReceiptLine, opener: HTMLElement) => void;
  parked: boolean;
};

const ShoppingReceiptContext = createContext<ReceiptEntry | null>(null);

/** Keep the pending receipt above live rows so a refresh cannot remove its draft or retry key. */
export function ShoppingReceiptHost({ today, storagePlaces, children, accountId }: {
  accountId: string;
  today: string;
  storagePlaces: PurchaseDialogProps["storagePlaces"];
  children: ReactNode;
}) {
  const [draft, setDraft] = useState<ReceiptDraft | null>(null);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);
  const fallback = useRef<HTMLElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const parked = draft !== null && !open;
  return (
    <ShoppingReceiptContext.Provider value={{
      parked,
      start: (line, opener) => {
        if (draft) return;
        trigger.current = opener;
        returnFocusRef.current = opener;
        setDraft({ ...line, today, storagePlaces, accountId });
        setOpen(true);
      },
    }}>
      <section ref={fallback} tabIndex={-1} aria-label="Shopping suggestions" className="flex flex-col gap-5">
        {parked ? (
          <Button
            variant="secondary"
            className="self-start"
            onClick={() => setOpen(true)}
          >
            Resume receipt for {draft.partName}
          </Button>
        ) : null}
        {children}
      </section>
      {draft ? (
        <PurchaseDialog
          {...draft}
          shopping={{
            open,
            arrival: draft.arrival,
            returnFocusRef,
            onDismiss: (keepDraft) => {
              returnFocusRef.current = !keepDraft && trigger.current?.isConnected ? trigger.current : fallback.current;
              setOpen(false);
              if (!keepDraft) setDraft(null);
            },
            onRecorded: () => {
              returnFocusRef.current = fallback.current;
              setOpen(false);
              setDraft(null);
            },
          }}
        />
      ) : null}
    </ShoppingReceiptContext.Provider>
  );
}

export function RecordArrivalButton({ line }: { line: ReceiptLine }) {
  const receipt = useContext(ShoppingReceiptContext);
  if (!receipt) return null;
  return (
    <Button
      variant="secondary"
      size="sm"
      className="shrink-0 self-start"
      aria-label={`Record arrival for ${line.partName}`}
      disabled={receipt.parked}
      onClick={(event) => receipt.start(line, event.currentTarget)}
    >
      Record arrival
    </Button>
  );
}
