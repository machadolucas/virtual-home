"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ClipboardCopy } from "lucide-react";
import { Button, Textarea, toast } from "@/ui";

/** Clipboard access can fail on the LAN. Keep a focusable manual copy fallback. */
export function CopyAsText({ text }: { text: string }) {
  const [revealed, setRevealed] = useState(false);
  const [failed, setFailed] = useState(false);
  const textareaId = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (failed && revealed) textarea.current?.focus();
  }, [failed, revealed]);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setFailed(false);
      toast({ title: "Copied", description: "The list is on your clipboard.", tone: "success" });
    } catch {
      setRevealed(true);
      setFailed(true);
      // A repeated failure should return focus to the already visible text as well.
      textarea.current?.focus();
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void copy()}
          icon={<ClipboardCopy aria-hidden="true" />}
        >
          Copy shopping list
        </Button>
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={revealed}
          aria-controls={textareaId}
          onClick={() => {
            setRevealed((value) => !value);
            setFailed(false);
          }}
        >
          {revealed ? "Hide plain text" : "Show plain text"}
        </Button>
      </div>
      {failed ? (
        <p role="status" className="text-sm text-ink-2">
          Clipboard unavailable. The list is selected below for you to copy.
        </p>
      ) : null}
      <Textarea
        ref={textarea}
        id={textareaId}
        readOnly
        hidden={!revealed}
        value={text}
        rows={Math.min(12, text.split("\n").length + 1)}
        aria-label="The shopping list as plain text"
        className="font-mono text-xs"
        onFocus={(event) => event.currentTarget.select()}
      />
    </div>
  );
}
