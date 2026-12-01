import { saveRoomSurvey } from "../roomSurveyApi";
import type { RoomSurveyCapture } from "../roomSurveyTypes";
import type { HouseRuntime } from "../runtime";

interface SurveyStatus {
  requestId: string;
  roomId: string;
  status: "saving" | "retry";
  message: string;
}

interface PendingSurvey {
  base: string;
  userId: string;
  modelId: string;
  capture: RoomSurveyCapture;
  status: SurveyStatus;
}

// A sampled reference stays in this authenticated House tab, independent of the XR session.
const references = new WeakMap<HouseRuntime, PendingSurvey>();
const listeners = new WeakMap<HouseRuntime, Set<() => void>>();
const notify = (runtime: HouseRuntime) => listeners.get(runtime)?.forEach((listener) => listener());

function currentReference(runtime: HouseRuntime): PendingSurvey | undefined {
  const reference = references.get(runtime);
  if (!reference) return undefined;
  const { modelId, fingerprint } = runtime.store.getState();
  return reference.base === runtime.base && reference.userId === runtime.userId &&
    reference.modelId === modelId && reference.capture.fingerprint === fingerprint ? reference : undefined;
}

export function getPendingRoomSurvey(runtime: HouseRuntime): SurveyStatus | null {
  return currentReference(runtime)?.status ?? null;
}

export function subscribePendingRoomSurvey(runtime: HouseRuntime, listener: () => void): () => void {
  const set = listeners.get(runtime) ?? new Set();
  listeners.set(runtime, set);
  set.add(listener);
  const unsubscribe = runtime.store.subscribe((next, previous) => {
    if (next.modelId !== previous.modelId || next.fingerprint !== previous.fingerprint) listener();
  });
  return () => { set.delete(listener); unsubscribe(); };
}

function remove(runtime: HouseRuntime, reference: PendingSurvey): void {
  if (references.get(runtime) !== reference) return;
  references.delete(runtime);
  notify(runtime);
}

async function upload(runtime: HouseRuntime, reference: PendingSurvey) {
  reference.status = { ...reference.status, status: "saving", message: "Saving room reference…" };
  notify(runtime);
  try {
    const saved = await saveRoomSurvey(reference.base, reference.capture, reference.userId);
    remove(runtime, reference);
    return saved;
  } catch (error) {
    if (currentReference(runtime) === reference) {
      reference.status = { ...reference.status, status: "retry", message: error instanceof Error ? error.message : "Could not save the room reference." };
      notify(runtime);
    } else remove(runtime, reference);
    throw error;
  }
}

export async function stageRoomSurveyReference(runtime: HouseRuntime, capture: RoomSurveyCapture) {
  const { modelId, fingerprint } = runtime.store.getState();
  const { base, userId } = runtime;
  if (!modelId || !userId || capture.fingerprint !== fingerprint) throw new Error("This survey belongs to a previous House workspace.");
  const existing = currentReference(runtime);
  if (existing) {
    if (existing.capture.requestId !== capture.requestId) throw new Error("Retry or discard the pending room reference before saving another.");
    if (existing.status.status === "saving") throw new Error("The room reference is already saving.");
    return upload(runtime, existing);
  }
  const reference: PendingSurvey = {
    base, userId, modelId, capture,
    status: { requestId: capture.requestId, roomId: capture.roomId, status: "saving", message: "Saving room reference…" },
  };
  references.set(runtime, reference);
  return upload(runtime, reference);
}

export async function retryPendingRoomSurvey(runtime: HouseRuntime) {
  const reference = currentReference(runtime);
  return reference?.status.status === "retry" ? upload(runtime, reference) : null;
}

export function discardPendingRoomSurvey(runtime: HouseRuntime): boolean {
  const reference = currentReference(runtime);
  if (reference?.status.status !== "retry") return false;
  remove(runtime, reference);
  return true;
}
