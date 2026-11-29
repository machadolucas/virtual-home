"use client";

import { useState } from "react";
import { Button, Input } from "@/ui";

export function QuestPairing({ account }: { account: string }) {
  const [code, setCode] = useState("");
  const [stage, setStage] = useState<"enter" | "review" | "done">("enter");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(approve: boolean) {
    if (busy) return;
    setBusy(true);
    setNotice("");
    try {
      if (stage === "enter") {
        const response = await fetch("/api/auth/device?user_code=" + encodeURIComponent(code), { cache: "no-store" });
        const data = await response.json();
        if (!response.ok || data.client_id !== "virtual-home-quest" || data.status !== "pending") throw new Error();
        setStage("review");
      } else {
        const response = await fetch("/api/auth/device/" + (approve ? "approve" : "deny"), {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userCode: code }),
        });
        if (!response.ok) throw new Error();
        setStage("done");
        setNotice(approve ? "Approved. Put on your Quest to continue." : "Request declined.");
      }
    } catch {
      setStage("enter");
      setNotice("Could not verify this request. Check the code in your headset and try again.");
    } finally { setBusy(false); }
  }
  return <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submit(true); }}>
    {stage === "enter" && <label className="block space-y-2"><span>Enter the eight letters or digits shown inside your Quest.</span>
      <Input value={code} maxLength={8} autoComplete="off" autoCapitalize="characters" spellCheck={false}
        onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z2-9]/g, ""))} /></label>}
    {stage === "review" && <p>Check that your headset shows <strong>{code}</strong>. Approving signs Virtual Home on that Quest in as <strong>{account}</strong>, with your usual access to the home and its equipment. Approve only a request you started on your own Quest.</p>}
    {stage !== "done" && <div className="flex gap-3"><Button type="submit" disabled={busy || code.length !== 8}>{stage === "enter" ? "Check code" : "Approve Quest"}</Button>
      {stage === "review" && <Button type="button" disabled={busy} onClick={() => void submit(false)}>Decline</Button>}</div>}
    <p role="status">{notice}</p>
  </form>;
}
