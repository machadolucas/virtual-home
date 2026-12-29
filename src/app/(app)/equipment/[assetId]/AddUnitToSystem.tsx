"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { Button } from "@/ui";
import { AddToSystemDialog, type SystemReview } from "../AddToSystemDialog";

export function AddUnitToSystem({ review }: { review: SystemReview }) {
  const router = useRouter();
  const trigger = useRef<HTMLButtonElement>(null);
  // Keep the choices and symbol the member saw when opening the dialog across refreshes.
  const [snapshot, setSnapshot] = useState<SystemReview | null>(null);

  return (
    <>
      <Button ref={trigger} size="sm" className="min-h-11 md:min-h-8" aria-haspopup="dialog"
        icon={<Plus aria-hidden="true" />} onClick={() => setSnapshot(review)}>
        Add to system
      </Button>
      {snapshot && (
        <AddToSystemDialog
          review={snapshot}
          returnFocusRef={trigger}
          onCancel={() => setSnapshot(null)}
          onSaved={() => {
            setSnapshot(null);
            router.refresh();
          }}
        />
      )}
    </>
  );
}
