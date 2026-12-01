import { assertSupportedCommand, type EquipmentHaControlsResponse, type HaControlCommand, type HaRgbColor } from "@/domain/haControl";
import { request, sendEquipmentCommand } from "@/features/assets/equipmentControlClient";
import { classifyState, haStore, readEntityState, readingConnection } from "../store/haStore";
import type { Placement } from "../model/types";
import type { PanelPage, PanelRow } from "./panel";

/** An immersive presentation of the same authenticated command and observation paths as the card. */
export class HeadsetEquipment {
  private data: EquipmentHaControlsResponse | null = null;
  private readonly base: string;
  private entityId: string | null = null;
  private alive = true;
  private readonly pending = new Set<string>();
  private readonly notices = new Map<string, string>();
  private loading = false;
  private readError = "";
  private lastRead = -Infinity;
  private draft: Extract<HaControlCommand, { type: "turn_on" }> = { type: "turn_on" };

  constructor(readonly placement: Placement) {
    this.base = `/api/equipment/${encodeURIComponent(placement.equipmentId)}/controls`;
  }
  dispose() { this.alive = false; }
  async refresh() {
    if (!this.alive || this.loading) return;
    this.loading = true; this.lastRead = performance.now();
    try { this.data = await request<EquipmentHaControlsResponse>(this.base); this.readError = ""; }
    catch (error) { this.readError = error instanceof Error ? error.message : "Controls unavailable"; }
    finally { this.loading = false; }
  }
  private async send(id: string, command: HaControlCommand) {
    const entity = this.data?.entities.find(e => e.registryId === id);
    if (!this.alive || id !== this.entityId || this.pending.has(id) || this.readError || !this.data?.connected || !entity?.available) return;
    if (assertSupportedCommand(entity.entityId.split(".")[0]!, entity.capabilities, command)) return;
    this.pending.add(id);
    this.notices.set(id, "Sending to Home Assistant…");
    const submittedDraft = this.draft;
    try {
      await sendEquipmentCommand(this.base, entity.registryId, command, () => this.alive);
      this.notices.set(id, "Sent to Home Assistant. Reported state updates separately.");
      if (this.draft === submittedDraft) this.draft = { type: "turn_on" };
      if (this.alive) await this.refresh();
    } catch (error) { this.notices.set(id, error instanceof Error ? error.message : "Command failed"); }
    finally { this.pending.delete(id); }
  }
  menu(): PanelPage {
    if (performance.now() - this.lastRead > 5000) void this.refresh();
    const ha = haStore.getState();
    const rows: PanelRow[] = [];
    const entity = this.data?.entities.find(e => e.registryId === this.entityId);
    if (entity) {
      const caps = entity.capabilities;
      const id = entity.registryId;
      const enabled = !this.readError && this.data?.connected && entity.available && !this.pending.has(id);
      const domain = entity.entityId.split(".")[0]!;
      const validDraft = !assertSupportedCommand(domain, caps, this.draft);
      const action = (label: string, command: HaControlCommand, supported = true) => rows.push({
        id: id + "/" + label, label, act: enabled && supported ? () => void this.send(id, command) : undefined,
      });
      action("Turn on", { type: "turn_on" }); action("Turn off", { type: "turn_off" });
      if (caps.brightness) {
        const value = this.draft.brightness ?? entity.brightness ?? 255;
        rows.push({ id: id + "/brightness", label: `Brightness  ${Math.round(value / 2.55)}%`, value: value / 255,
          act: enabled ? f => { this.draft.brightness = Math.max(1, Math.round(f * 255)); } : undefined });
      }
      if (caps.colorTemperature && caps.minKelvin != null && caps.maxKelvin != null) {
        const low = caps.minKelvin, high = caps.maxKelvin;
        const value = this.draft.colorTempKelvin ?? entity.colorTempKelvin ?? low;
        rows.push({ id: `${id}/white/${low}/${high}`, label: `White temperature  ${value} K`, value: (value - low) / Math.max(1, high - low),
          act: enabled ? f => { delete this.draft.rgbColor; this.draft.colorTempKelvin = Math.round(low + f * (high - low)); } : undefined });
      }
      if (caps.color) {
        const rgb = this.draft.rgbColor ?? entity.rgbColor ?? [255, 255, 255];
        ["Red", "Green", "Blue"].forEach((label, i) => {
          rows.push({ id: id + "/" + label, label: `${label}  ${rgb[i]}`, value: rgb[i]! / 255, act: enabled ? f => {
            const changed: HaRgbColor = [...(this.draft.rgbColor ?? rgb)]; changed[i] = Math.round(f * 255);
            delete this.draft.colorTempKelvin; this.draft.rgbColor = changed;
          } : undefined });
        });
      }
      if (Object.keys(this.draft).length > 1) action("Apply settings and turn on", { ...this.draft }, validDraft);
      if (!validDraft) rows.push({ id: id + "/remove-unavailable", label: "Remove unavailable edits", act: () => {
        if (!caps.brightness) delete this.draft.brightness;
        if (!caps.color) delete this.draft.rgbColor;
        if (this.draft.colorTempKelvin !== undefined && assertSupportedCommand(domain, caps, {
          type: "turn_on", colorTempKelvin: this.draft.colorTempKelvin,
        })) delete this.draft.colorTempKelvin;
      } });
      rows.push({ label: "Back to equipment readings", act: () => { this.entityId = null; } });
      return { title: entity.name, lines: [`Reported: ${entity.state}`, this.readError || (!enabled && !this.pending.has(id) ? "Control unavailable" : ""),
        validDraft ? "" : "Settings changed. Adjust your draft or remove unavailable edits.", this.notices.get(id) ?? ""], rows };
    }
    const links = this.placement.linkedEntities ?? [];
    const primaryId = this.placement.entityId;
    const readings = primaryId && !links.some((link) => link.entityId === primaryId)
      ? [...links, { entityId: primaryId, name: null }]
      : links;
    for (const link of readings) {
      const name = link.name ?? link.entityId;
      const reading = readEntityState(ha.entities, link);
      const status = classifyState(reading, readingConnection(ha), Date.now());
      rows.push({ label: `${name} · ${status === "live" ? [reading?.state, reading?.unit].filter(Boolean).join(" ") : status}` });
    }
    const entities = this.data?.entities ?? [];
    const controls = entities.map(e => ({ id: "control/" + e.registryId, label: `Control · ${e.name}`,
      detail: entities.some(other => other !== e && other.name === e.name) ? e.entityId : undefined, act: () => {
      this.entityId = e.registryId; this.draft = { type: "turn_on" };
    } }));
    return { title: this.placement.name, lines: [this.readError || (!this.data ? "Reading controls…" : !this.data.connected ? "Home Assistant disconnected" : "Equipment readings and controls")], rows: [...controls, ...rows] };
  }
}
