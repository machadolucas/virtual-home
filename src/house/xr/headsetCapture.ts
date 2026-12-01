import { saveModelFix } from "../modelFixApi";
import type { ModelFixCapture } from "../modelFixTypes";
import type { HouseRuntime } from "../runtime";

type CaptureStatus = { status: "encoding" | "saving" | "retry"; message: string };
type PendingCapture = {
  scope: { base: string; userId: string | undefined; modelId: string | null };
  requestId: string;
  view: Omit<ModelFixCapture, "images">;
  image?: Blob;
  status: CaptureStatus;
};

// One retained frame per authenticated House workspace. Component and XR session
// lifetimes can end independently while an encode or an upload is in flight.
const captures = new WeakMap<HouseRuntime, PendingCapture>();
const listeners = new WeakMap<HouseRuntime, Set<() => void>>();
const notify = (runtime: HouseRuntime) => listeners.get(runtime)?.forEach(listener => listener());

export function getPendingHeadsetCapture(runtime: HouseRuntime): CaptureStatus | null {
  return captures.get(runtime)?.status ?? null;
}

export function subscribeHeadsetCapture(runtime: HouseRuntime, listener: () => void): () => void {
  const set = listeners.get(runtime) ?? new Set();
  listeners.set(runtime, set);
  set.add(listener);
  return () => { set.delete(listener); };
}

function setStatus(runtime: HouseRuntime, record: PendingCapture, status: CaptureStatus): void {
  record.status = status;
  notify(runtime);
}

function remove(runtime: HouseRuntime, record: PendingCapture): void {
  if (captures.get(runtime) !== record) return;
  captures.delete(runtime);
  notify(runtime);
}

async function upload(runtime: HouseRuntime, record: PendingCapture) {
  const { base, userId, modelId } = record.scope;
  if (runtime.base !== base || runtime.userId !== userId || runtime.store.getState().modelId !== modelId) {
    remove(runtime, record);
    throw new Error("This capture belongs to the previous House workspace.");
  }
  if (!record.image) return null;
  setStatus(runtime, record, { status: "saving", message: "Saving headset capture…" });
  try {
    if (!userId) throw new Error("Open the signed-in House workspace to save a headset capture.");
    const saved = await saveModelFix(base, { ...record.view, images: [record.image] }, record.requestId, undefined, userId);
    remove(runtime, record);
    return saved;
  } catch (error) {
    setStatus(runtime, record, { status: "retry", message: error instanceof Error ? error.message : "Could not save the headset capture." });
    throw error;
  }
}

export async function stageHeadsetCapture(runtime: HouseRuntime, view: Omit<ModelFixCapture, "images">, image: Promise<Blob>) {
  if (captures.has(runtime)) return null;
  const record: PendingCapture = {
    scope: { base: runtime.base, userId: runtime.userId, modelId: runtime.store.getState().modelId },
    requestId: crypto.randomUUID(), view,
    status: { status: "encoding", message: "Encoding headset capture…" },
  };
  captures.set(runtime, record);
  notify(runtime);
  try { record.image = await image; }
  catch {
    remove(runtime, record);
    throw new Error("Image encoding failed. Capture again.");
  }
  return upload(runtime, record);
}

export async function retryHeadsetCapture(runtime: HouseRuntime) {
  const record = captures.get(runtime);
  return record?.status.status === "retry" ? upload(runtime, record) : null;
}

export function pendingHeadsetMeasurement(runtime: HouseRuntime) {
  return captures.get(runtime)?.view.viewpoint.routeMeasurement;
}

export function getPendingHeadsetImage(runtime: HouseRuntime): Blob | null {
  const record = captures.get(runtime);
  return record?.status.status === "retry" ? record.image ?? null : null;
}

export function discardPendingHeadsetCapture(runtime: HouseRuntime): boolean {
  const record = captures.get(runtime);
  if (record?.status.status !== "retry") return false;
  remove(runtime, record);
  return true;
}
