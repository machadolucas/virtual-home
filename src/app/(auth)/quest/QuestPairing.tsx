"use client";

import { useState } from "react";
import { Button, Input } from "@/ui";

const validCode = /^[A-HJ-NP-Z2-9]{8}$/;

export function QuestPairing({ account }: { account: string }) {
  const [code, setCode] = useState("");
  const [reviewCode, setReviewCode] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(approve: boolean) {
    if (busy || done || (!reviewCode && !validCode.test(code))) return;
    setBusy(true);
    setNotice("");
    try {
      if (!reviewCode) {
        const response = await fetch("/api/auth/device?user_code=" + encodeURIComponent(code), { cache: "no-store" });
        if (!response.ok) {
          setNotice(response.status === 429 ? "Too many attempts. Wait a moment and try again." :
            "Check the code on your Quest. If it has expired, get a new code in the headset.");
          return;
        }
        const data = await response.json();
        if (data.client_id !== "virtual-home-quest" || data.status !== "pending" || data.user_code !== code) {
          setNotice("This code has no pending Virtual Home request. Check the code on your Quest.");
          return;
        }
        setReviewCode(code);
      } else {
        const response = await fetch("/api/auth/device/" + (approve ? "approve" : "deny"), {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userCode: reviewCode }),
        });
        if (!response.ok) {
          setReviewCode(null);
          setNotice("The request could not be confirmed. Check your Quest before trying again.");
          return;
        }
        setDone(true);
        setNotice(approve ? "Approved. Put on your Quest to continue." : "Request declined.");
      }
    } catch {
      setReviewCode(null);
      setNotice(reviewCode ? "The connection dropped before confirmation. Check your Quest before trying again." :
        "Could not reach Virtual Home. Your code is still here to retry.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(true); }}>
      {!done && !reviewCode && (
        <label className="block space-y-2">
          <span>Enter the eight letters or digits shown inside your Quest.</span>
          <Input value={code} readOnly={busy} maxLength={32} autoComplete="off" autoCapitalize="characters" spellCheck={false}
            onChange={(event) => {
              setCode(event.target.value.toUpperCase().replace(/[\s-]/g, ""));
              setNotice("");
            }} />
        </label>
      )}
      {!done && reviewCode && (
        <p>Check that your headset shows <strong className="whitespace-nowrap font-mono">{reviewCode.slice(0, 4)} {reviewCode.slice(4)}</strong>. Approving signs Virtual Home on that Quest in as <strong>{account}</strong>, with your usual access to the home and its equipment. Approve only a request you started on your own Quest.</p>
      )}
      {!done && (
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={busy || (!reviewCode && !validCode.test(code))}>
            {reviewCode ? "Approve Quest" : "Check code"}
          </Button>
          {reviewCode && <Button type="button" disabled={busy} onClick={() => void submit(false)}>Decline</Button>}
        </div>
      )}
      <p role="status">{notice}</p>
    </form>
  );
}
