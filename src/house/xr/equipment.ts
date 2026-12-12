import { assertSupportedCommand, type EquipmentHaControlsResponse, type HaControlCommand, type HaControlEntity, type HaRgbColor } from "@/domain/haControl";
import { checkEquipmentCommand, controlHeaders, request, sendEquipmentCommand, UnconfirmedCommand } from "@/features/assets/equipmentControlClient";
import { classifyState, haStore, readEntityState, readingConnection } from "../store/haStore";
import { readableEntityName } from "@/domain/haReadings";
import { diagnosticMeasurement, visibleMeasurement, formatEquipmentReading } from "../model/equipmentLabel";
import type { Placement, PlacementLinkedEntity } from "../model/types";
import type { PanelPage, PanelRow } from "./panel";

type Receipt = { name: string; pending: boolean; message: string; unknown?: UnconfirmedCommand };
const controlsUrl = (equipmentId: string) => `/api/equipment/${encodeURIComponent(equipmentId)}/controls`;

/** Only command progress is shared between cards. Control reads and drafts belong to each card. */
export class HeadsetEquipmentCommands {
  private readonly equipment = new Map<string, Map<string, Receipt>>();
  private readonly session = new AbortController();

  constructor(readonly accountId?: string | null) {}

  receipts(equipmentId: string): ReadonlyMap<string, Receipt> | undefined {
    return this.equipment.get(equipmentId);
  }

  async send(equipmentId: string, entity: HaControlEntity, command: HaControlCommand, checkControls: () => Promise<boolean>) {
    const { registryId, name } = entity;
    const { signal } = this.session;
    if (signal.aborted) return false;
    let receipts = this.equipment.get(equipmentId);
    if (!receipts) this.equipment.set(equipmentId, receipts = new Map());
    const previous = receipts.get(registryId);
    if (previous?.pending || previous?.unknown) return false;
    const receipt: Receipt = { name, pending: true, message: "Checking latest controls…" };
    receipts.set(registryId, receipt);
    try {
      if (!await checkControls()) {
        if (previous) receipts.set(registryId, previous);
        else receipts.delete(registryId);
        return false;
      }
      if (signal.aborted) return false;
      receipt.message = "Sending command…";
      await sendEquipmentCommand(controlsUrl(equipmentId), registryId, command, () => !signal.aborted, {
        signal,
        accountId: this.accountId,
        onChecking: () => { receipt.message = "Checking the original command…"; },
        onQueued: () => { receipt.message = "Command queued. Waiting for Home Assistant…"; },
      });
      if (signal.aborted) return false;
      receipt.message = "Sent to Home Assistant. Reported state updates separately.";
      return true;
    } catch (error) {
      if (error instanceof UnconfirmedCommand) receipt.unknown = error;
      if (!signal.aborted) receipt.message = error instanceof Error ? error.message : "Command failed";
      return false;
    } finally { receipt.pending = false; }
  }

  async resolve(equipmentId: string, registryId: string, receipt: Receipt, inspected: boolean) {
    const { signal } = this.session;
    if (signal.aborted || receipt.pending || !receipt.unknown ||
        this.receipts(equipmentId)?.get(registryId) !== receipt) return;
    if (inspected) {
      receipt.unknown = undefined;
      receipt.message = "Previous result unknown. Controls available again.";
      return;
    }
    if (receipt.unknown.terminal) return;
    receipt.pending = true;
    receipt.message = "Checking the original command…";
    try {
      await checkEquipmentCommand(controlsUrl(equipmentId), registryId, receipt.unknown.requestId,
        () => !signal.aborted, { signal, accountId: this.accountId });
      receipt.unknown = undefined;
      receipt.message = "Sent to Home Assistant. Reported state updates separately.";
    } catch (error) {
      receipt.unknown = error instanceof UnconfirmedCommand ? error : undefined;
      receipt.message = error instanceof Error ? error.message : "Could not check the command.";
    } finally { receipt.pending = false; }
  }

  dispose() {
    this.session.abort();
    this.equipment.clear();
  }
}

/** An immersive presentation of the same authenticated command and observation paths as the card. */
export class HeadsetEquipment {
  private data: EquipmentHaControlsResponse | null = null;
  private readonly base: string;
  private entityId: string | null = null;
  private diagnosticsOpen = false;
  private alive = true;
  private reading: AbortController | null = null;
  private readError = "";
  private lastRead = -Infinity;
  private draft: Extract<HaControlCommand, { type: "turn_on" }> = { type: "turn_on" };

  constructor(readonly placement: Placement, private readonly commands: HeadsetEquipmentCommands) {
    this.base = controlsUrl(placement.equipmentId);
  }
  dispose() {
    this.alive = false;
    this.reading?.abort();
  }
  async refresh(force = false) {
    if (!this.alive || (this.reading && !force)) return null;
    this.reading?.abort();
    const reading = new AbortController();
    this.reading = reading;
    this.lastRead = performance.now();
    try {
      const data = await request<EquipmentHaControlsResponse>(this.base, { signal: reading.signal, headers: controlHeaders(this.commands.accountId) });
      if (reading.signal.aborted) return null;
      this.data = data;
      this.readError = "";
      return data;
    } catch (error) {
      if (!reading.signal.aborted) this.readError = error instanceof Error ? error.message : "Controls unavailable";
      return null;
    } finally {
      if (this.reading === reading) this.reading = null;
    }
  }
  private async send(id: string, command: HaControlCommand) {
    const entity = this.data?.entities.find(e => e.registryId === id);
    if (!this.alive || id !== this.entityId || this.readError || !this.data?.connected || !entity?.available) return;
    if (assertSupportedCommand(entity.entityId.split(".")[0]!, entity.capabilities, command)) return;
    const submittedDraft = this.draft;
    const sent = await this.commands.send(this.placement.equipmentId, entity, command, async () => {
      const latest = await this.refresh(true);
      if (!this.alive || this.entityId !== id) return false;
      if (!latest) throw new Error(this.readError || "Could not read the latest controls.");
      const current = latest.entities.find(item => item.registryId === id);
      if (!latest.connected) throw new Error("Home Assistant is disconnected.");
      if (!current?.available) throw new Error("This entity is no longer available for control.");
      if (assertSupportedCommand(current.entityId.split(".")[0]!, current.capabilities, command))
        throw new Error("The device capabilities changed. Review the current controls.");
      return true;
    });
    if (!sent || !this.alive || this.entityId !== id) return;
    if (this.draft === submittedDraft && Object.keys(command).length > 1) this.draft = { type: "turn_on" };
    await this.refresh();
  }
  menu(): PanelPage {
    if (performance.now() - this.lastRead > 5000) void this.refresh();
    const ha = haStore.getState();
    const rows: PanelRow[] = [];
    const receipts = this.commands.receipts(this.placement.equipmentId);
    const entity = this.data?.entities.find(e => e.registryId === this.entityId);
    if (entity) {
      const caps = entity.capabilities;
      const id = entity.registryId;
      const receipt = receipts?.get(id);
      const enabled = !this.readError && this.data?.connected && entity.available && !receipt?.pending && !receipt?.unknown;
      if (receipt?.unknown && !receipt.pending) {
        const resolve = async (inspected: boolean) => {
          if (!this.alive || this.entityId !== id) return;
          await this.commands.resolve(this.placement.equipmentId, id, receipt, inspected);
          await this.refresh(true);
        };
        if (!receipt.unknown.terminal) rows.push({ id: id + "/check", label: "Check status", act: () => void resolve(false) });
        rows.push({ id: id + "/inspected", label: "I checked the device", act: () => void resolve(true) });
      }
      const domain = entity.entityId.split(".")[0]!;
      const validDraft = !assertSupportedCommand(domain, caps, this.draft);
      const edit = (apply: NonNullable<PanelRow["act"]>) => (value: number) => {
        const current = this.commands.receipts(this.placement.equipmentId)?.get(id);
        if (this.alive && this.entityId === id && !current?.pending && !current?.unknown)
          apply(value);
      };
      const action = (label: string, command: HaControlCommand, supported = true) => rows.push({
        id: id + "/" + label, label, act: enabled && supported ? () => void this.send(id, command) : undefined,
      });
      action("Turn on", { type: "turn_on" }); action("Turn off", { type: "turn_off" });
      if (caps.brightness) {
        const value = this.draft.brightness ?? entity.brightness ?? 255;
        rows.push({ id: id + "/brightness", label: `Brightness  ${Math.round(value / 2.55)}%`, value: value / 255,
          act: enabled ? edit(f => { this.draft.brightness = Math.max(1, Math.round(f * 255)); }) : undefined });
      }
      if (caps.colorTemperature && caps.minKelvin != null && caps.maxKelvin != null) {
        const low = caps.minKelvin, high = caps.maxKelvin;
        const value = this.draft.colorTempKelvin ?? entity.colorTempKelvin ?? low;
        rows.push({ id: `${id}/white/${low}/${high}`, label: `White temperature  ${value} K`, value: (value - low) / Math.max(1, high - low),
          act: enabled ? edit(f => { delete this.draft.rgbColor; this.draft.colorTempKelvin = Math.round(low + f * (high - low)); }) : undefined });
      }
      if (caps.color) {
        const rgb = this.draft.rgbColor ?? entity.rgbColor ?? [255, 255, 255];
        ["Red", "Green", "Blue"].forEach((label, i) => {
          rows.push({ id: id + "/" + label, label: `${label}  ${rgb[i]}`, value: rgb[i]! / 255, act: enabled ? edit(f => {
            const changed: HaRgbColor = [...(this.draft.rgbColor ?? rgb)]; changed[i] = Math.round(f * 255);
            delete this.draft.colorTempKelvin; this.draft.rgbColor = changed;
          }) : undefined });
        });
      }
      if (Object.keys(this.draft).length > 1) action("Apply settings and turn on", { ...this.draft }, validDraft);
      if (!validDraft) rows.push({ id: id + "/remove-unavailable", label: "Remove unavailable edits", act: edit(() => {
        if (!caps.brightness) delete this.draft.brightness;
        if (!caps.color) delete this.draft.rgbColor;
        if (this.draft.colorTempKelvin !== undefined && assertSupportedCommand(domain, caps, {
          type: "turn_on", colorTempKelvin: this.draft.colorTempKelvin,
        })) delete this.draft.colorTempKelvin;
      }) });
      rows.push({ label: "Back to equipment readings", act: () => { if (this.alive && this.entityId === id) this.entityId = null; } });
      return { title: entity.name, lines: [`Reported: ${entity.state}`, this.readError || (!enabled && !receipt?.pending && !receipt?.unknown ? "Control unavailable" : ""),
        validDraft ? "" : "Settings changed. Adjust your draft or remove unavailable edits.", receipt?.message ?? ""], rows };
    }
    const links = this.placement.linkedEntities ?? [];
    const primaryId = this.placement.entityId;
    const readings: PlacementLinkedEntity[] = links.filter(visibleMeasurement);
    if (primaryId && !links.some(link => link.entityId === primaryId)) {
      const legacy: PlacementLinkedEntity = { entityId: primaryId, name: null, deviceClass: null, role: "primary", unit: null };
      if (visibleMeasurement(legacy)) readings.push(legacy);
    }
    const connection = readingConnection(ha);
    const now = Date.now();
    const diagnostics: PanelRow[] = [];
    for (const link of readings) {
      const reading = readEntityState(ha.entities, link);
      const status = classifyState(reading, connection, now, link.deviceClass);
      const destination = diagnosticMeasurement(link) && link.entityId !== primaryId ? diagnostics : rows;
      const value = connection !== "open" ? "Disconnected"
        : !reading ? "No reading yet" : status === "unknown" ? "Unknown"
        : formatEquipmentReading(reading, link) + (status === "stale" ? " (stale)" : "");
      destination.push({ id: "reading/" + (link.registryId ?? link.entityId),
        label: readableEntityName(link.name, link.entityId), detail: value });
    }
    if (diagnostics.length) {
      rows.push({ id: "equipment-diagnostics", label: `${this.diagnosticsOpen ? "Hide" : "Show"} diagnostics (${diagnostics.length})`,
        act: () => { if (this.alive) this.diagnosticsOpen = !this.diagnosticsOpen; } });
      if (this.diagnosticsOpen) rows.push(...diagnostics);
    }
    const entities = this.data?.entities ?? [];
    const controls = entities.map(e => ({ id: "control/" + e.registryId, label: `Control · ${e.name}`,
      detail: [entities.some(other => other !== e && other.name === e.name) ? e.entityId : null,
        receipts?.get(e.registryId)?.message].filter(Boolean).join(" · ") || undefined, act: () => {
      if (!this.alive) return;
      this.entityId = e.registryId; this.draft = { type: "turn_on" };
    } }));
    const unavailableReceipts = [...(receipts ?? [])].flatMap(([id, receipt]) =>
      entities.some(entity => entity.registryId === id) ? [] : [`${receipt.name} · ${receipt.message}`]);
    return { title: this.placement.name, lines: [this.readError || (!this.data ? "Reading controls…" : !this.data.connected ? "Home Assistant disconnected" : "Equipment readings and controls"),
      ...unavailableReceipts], rows: [...controls, ...rows] };
  }
}
