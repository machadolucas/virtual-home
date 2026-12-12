import type { HaControlCommand } from "@/domain/haControl";

const ERROR_LABELS: Record<string, string> = {
  ha_link_account_changed: "The signed-in account changed. Reopen this equipment before continuing.",
  ha_disconnected: "Home Assistant is disconnected. Try again when it reconnects.",
  entity_unavailable: "This entity is unavailable in Home Assistant.",
  unsupported_capability: "This device no longer supports that setting. Refresh its controls.",
  ha_timeout: "Home Assistant did not confirm the command. Refresh the device state before retrying.",
  result_unknown: "The command result is uncertain. Refresh the device state before retrying.",
  control_result_unknown: "The command result is uncertain. Refresh the device state before retrying.",
  ha_rejected: "Home Assistant rejected the command. Check the device and try again.",
  control_entity_unlinked: "This entity is no longer linked to the equipment. Refresh its controls.",
  control_entity_disabled: "This entity is disabled in Home Assistant. Refresh its controls.",
  control_capability_changed: "The device capabilities changed. Refresh its controls before trying again.",
  control_entity_missing: "This entity is no longer available. Refresh its controls.",
  control_entity_changed: "The entity changed before the command could be sent. Refresh its controls.",
  control_expired: "The command expired before it could be sent. Nothing was sent.",
  expired: "The command expired before it could be sent. Nothing was sent.",
};

class LostReply extends Error {}

export class UnconfirmedCommand extends Error {
  constructor(readonly requestId: string, readonly terminal = false) {
    super(terminal
      ? "Home Assistant did not confirm the result. Check the device before sending again."
      : "No confirmation yet. Check the status without resending the command.");
  }
}

export function controlHeaders(accountId?: string | null): Record<string, string> {
  return accountId ? { "x-vh-control-account": accountId } : {};
}

export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const deadline = AbortSignal.timeout(12_000);
  const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  let response: Response;
  let body: { error?: string; message?: string; hint?: string };
  try {
    response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init, signal });
    body = await response.json();
    if (!body || typeof body !== "object") throw new Error("Invalid response");
  } catch {
    if (init?.method === "POST") throw new LostReply();
    throw new Error("Could not read the latest Home Assistant response. Refresh and try again.");
  }
  if (init?.method === "POST" && (response.status === 408 || (response.status >= 500 && body.error !== "ha_disconnected"))) {
    throw new LostReply();
  }
  if (!response.ok) throw new Error(ERROR_LABELS[body.error ?? ""] ?? body.message ?? body.hint ?? "Could not contact Home Assistant. Refresh and try again.");
  return body as T;
}

function waitToPoll(signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, 500);
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}

interface Receipt {
  status?: string;
  error?: string | null;
  commandId?: string;
  requestId?: string;
  registryId?: string;
}

interface Options {
  signal?: AbortSignal;
  accountId?: string | null;
  onQueued?: () => void;
  onChecking?: () => void;
}

function checkResult(receipt: Receipt, requestId: string) {
  if (receipt.status === "sent") return true;
  if (receipt.status === "failed" || receipt.status === "expired") {
    const code = receipt.error ?? receipt.status;
    if (["control_result_unknown", "result_unknown", "ha_timeout"].includes(code)) {
      throw new UnconfirmedCommand(requestId, true);
    }
    throw new Error(ERROR_LABELS[code] ?? "Home Assistant could not complete the command.");
  }
  return false;
}

/** All retries are reads. The original submit can have committed even if the
 * network failed while sending back the server-generated command ID. */
export async function checkEquipmentCommand(
  base: string, registryId: string, requestId: string, alive: () => boolean, options: Options = {}, commandId?: string,
) {
  const deadline = Date.now() + 35_000;
  const signal = options.signal;
  let misses = 0;
  let byRequest = !commandId;
  let wait = !byRequest;
  while (alive() && !signal?.aborted && Date.now() < deadline) {
    if (wait) await waitToPoll(signal);
    wait = true;
    if (!alive() || signal?.aborted) return;
    const url = byRequest ? `${base}/requests/${encodeURIComponent(requestId)}` : `${base}/${encodeURIComponent(commandId!)}`;
    const receipt = await request<Receipt>(url, { signal, headers: controlHeaders(options.accountId) }).catch(() => null);
    if (!alive() || signal?.aborted) return;
    if (!receipt) {
      if (++misses >= 3) break;
      if (misses === 2) {
        byRequest = true;
        options.onChecking?.();
      }
      continue;
    }
    // Older servers provided only status when reading by known command ID.
    // Recovery by request always requires the complete identity.
    if ((byRequest && (!receipt.commandId || !receipt.requestId || !receipt.registryId)) ||
        (commandId && receipt.commandId !== undefined && commandId !== receipt.commandId) ||
        (receipt.requestId !== undefined && requestId !== receipt.requestId) ||
        (receipt.registryId !== undefined && registryId !== receipt.registryId)) break;
    if (checkResult(receipt, requestId)) return;
    if (receipt.status !== "queued" && receipt.status !== "sending") break;
    if (byRequest) {
      commandId = receipt.commandId;
      byRequest = false;
      options.onQueued?.();
    }
    misses = 0;
  }
  if (alive() && !signal?.aborted) throw new UnconfirmedCommand(requestId);
}

export async function sendEquipmentCommand(
  base: string, registryId: string, command: HaControlCommand, alive: () => boolean, options: Options = {},
) {
  if (!alive() || options.signal?.aborted) return;
  const requestId = crypto.randomUUID();
  const queued = await request<Receipt>(base, {
    method: "POST", headers: { "Content-Type": "application/json", ...controlHeaders(options.accountId) },
    body: JSON.stringify({ requestId, registryId, command }), signal: options.signal,
  }).catch(error => {
    if (error instanceof LostReply) return null;
    throw error;
  });
  if (!alive() || options.signal?.aborted) return;
  if (queued && checkResult(queued, requestId)) return;
  const commandId = typeof queued?.commandId === "string" ? queued.commandId : undefined;
  if (commandId) options.onQueued?.();
  else options.onChecking?.();
  return checkEquipmentCommand(base, registryId, requestId, alive, options, commandId);
}
