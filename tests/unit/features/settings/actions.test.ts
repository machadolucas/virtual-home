/**
 * Integration tests for the settings and Home Assistant action families.
 *
 * Three properties worth pinning here:
 *  - **a mapping is never auto-confirmed** (§7.3) — the suggester writes `suggested` rows only, and
 *    a rejection sticks so the same pairing is not re-proposed on every sync;
 *  - **acknowledging an alert is not resolving it** — `resolved_at_ms` stays null, because a human
 *    ticking a box does not make a battery full;
 *  - **a notify service reaches one person** — the uniqueness is global, or every reminder doubles.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

const mocks = vi.hoisted(() => ({ userId: { current: null as string | null } }));

// `server-only` is a build-time guard for the Next bundler; under Vitest its client entry throws.
vi.mock("server-only", () => ({}));

vi.mock("next/cache", () => ({
  revalidatePath: () => undefined,
  revalidateTag: () => undefined,
}));

vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {
    readonly status = 401 as const;
  }
  return {
    UnauthorizedError,
    requireFreshSession: async () => {
      if (mocks.userId.current === null) throw new UnauthorizedError();
      return { user: { id: mocks.userId.current }, session: { id: "test-session" } };
    },
    requireSession: async () => {
      if (mocks.userId.current === null) throw new UnauthorizedError();
      return { user: { id: mocks.userId.current }, session: { id: "test-session" } };
    },
  };
});

import { writeTx } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import {
  HOUSEHOLD_SETTING_ID,
  appAlert,
  auditLog,
  session,
  asset,
  assetHaLink,
  conditionEpisode,
  conditionRule,
  haArea,
  haDevice,
  haEntity,
  haFloor,
  idempotencyKey,
  householdSetting,
  memberAccess,
  location,
  locationMapping,
  system,
  systemAsset,
  user,
  userNotifyDevice,
} from "@/db/schema";
import { revokeSignedInDevice } from "@/server/actions/settings/sessions";
import { raiseAlert } from "@/domain/inventory";
import { writeIntegrationStatus } from "@/server/ha/status";
import { storePhoneServices } from "@/server/ha/notifyDirectory";
import { raiseAppAlert } from "@/domain/notify/alerts";
import { seedUser } from "../../../helpers/db";
import { systemClock } from "@/domain/time";
import {
  acknowledgeAlert,
  addNotifyDevice,
  removeNotifyDevice,
  setNotifyDeviceActive,
  updateDisplayColor,
  updateHouseholdSettings,
} from "@/server/actions/settings/household";
import {
  confirmAreaRooms,
  decideLocationMapping,
  refreshMappingSuggestions,
} from "@/server/actions/ha/mappings";
import { importHaDevice, importHaDevices, reviewImportedEquipment } from "@/server/actions/ha/import";
import { previewAdoptionRoom } from "@/server/actions/ha/adoptionRooms";
import { adoptionRooms, areaMatchOptions } from "@/server/queries/ha/adoptionRooms";
import { addSystemMembers, upsertSystem } from "@/server/actions/assets/systems";
import { changeHaReview, ignoredHaItems } from "@/server/services/haReview";
import {
  deleteConditionRule,
  setConditionRuleEnabled,
  upsertConditionRule,
} from "@/server/actions/ha/rules";
import { listLocationMappings, listMappingLocations } from "@/server/queries/ha/mappings";
import { importOwners, importTargets } from "@/server/queries/ha/importReview";
import { browseRegistry, listLinkableEntities, readDeviceEntities } from "@/server/queries/ha/registry";
import {
  expectRefusal,
  makeWorld,
  seedAsset,
  seedPart,
  teardown,
  unwrap,
  type World,
} from "../inventory/actionSetup";

let world: World;

beforeEach(() => {
  world = makeWorld();
  mocks.userId.current = world.user.id;
  writeTx(world.handle.db, (tx) => tx.insert(memberAccess).values({ userId: world.user.id, role: "owner", isActive: true, updatedAtMs: nowMs() }).run());
});

afterEach(() => {
  mocks.userId.current = null;
  teardown(world);
});

/** The settings form posts every field, so the tests need a complete baseline. */
function householdInput(overrides: Record<string, unknown> = {}) {
  return {
    displayName: "Example House",
    timezone: "Europe/Helsinki",
    deliveryTime: "09:00",
    reminderIntervalDays: 7,
    sendWindowStart: "08:00",
    sendWindowEnd: "21:30",
    catchupGapMinutes: 120,
    catchupDigestThreshold: 3,
    slotGraceMinutes: 30,
    actionTtlDays: 30,
    batteryThresholdPct: 15,
    batteryClearPct: 30,
    batterySustainMinutes: 120,
    batteryClearSustainMinutes: 360,
    batteryStaleHours: 48,
    reorderHorizonDays: 90,
    haBaseUrl: "http://homeassistant.local:8123",
    inventoryPushEnabled: false,
    ...overrides,
  } as Parameters<typeof updateHouseholdSettings>[0];
}

describe("updateHouseholdSettings", () => {
  it.each([
    [{ thresholdPct: 20 }, { batteryClearPct: 20 }, "batteryClearPct"],
    [{ clearThresholdPct: 25 }, { batteryThresholdPct: 26 }, "batteryThresholdPct"],
  ] as const)("keeps inherited battery levels valid for a rule with %o", async (rule, input, field) => {
    unwrap(await updateHouseholdSettings(householdInput()));
    const { ruleId } = unwrap(await upsertConditionRule({
      name: "Sensor reminder", kind: "low_battery", scope: "all_batteries", titleTemplate: "Replace cell", ...rule,
    }));
    const result = await updateHouseholdSettings(householdInput(input));
    expect(result).toMatchObject({
      ok: false, error: "rule_thresholds_conflict",
      details: { fieldErrors: { [field]: [expect.stringContaining("Sensor reminder")] } },
    });
    expect(world.handle.db.select().from(householdSetting).get()).toMatchObject({ batteryThresholdPct: 15, batteryClearPct: 30 });
    unwrap(await setConditionRuleEnabled({ ruleId, enabled: false }));
    unwrap(await updateHouseholdSettings(householdInput(input)));
    expect(expectRefusal(await setConditionRuleEnabled({ ruleId, enabled: true }))).toBe("rule_thresholds_invalid");
  });

  it("saves the whole form and attributes the change", async () => {
    unwrap(
      await updateHouseholdSettings(
        householdInput({ timezone: "Europe/Stockholm", deliveryTime: "07:30", reorderHorizonDays: 45 }),
      ),
    );
    const row = world.handle.db
      .select()
      .from(householdSetting)
      .where(eq(householdSetting.id, HOUSEHOLD_SETTING_ID))
      .get();
    expect(row?.timezone).toBe("Europe/Stockholm");
    expect(row?.deliveryTime).toBe("07:30");
    expect(row?.reorderHorizonDays).toBe(45);
    expect(row?.updatedBy).toBe(world.user.id);
  });

  it("refuses a clear level at or below the low level, so a battery cannot flap forever", async () => {
    expect(
      expectRefusal(
        await updateHouseholdSettings(
          householdInput({ batteryThresholdPct: 30, batteryClearPct: 20 }),
        ),
      ),
    ).toBe("invalid_request");
  });

  it("refuses a send window that ends before it starts", async () => {
    expect(
      expectRefusal(
        await updateHouseholdSettings(
          householdInput({ sendWindowStart: "22:00", sendWindowEnd: "08:00" }),
        ),
      ),
    ).toBe("invalid_request");
  });

  it("refuses an unknown time zone", async () => {
    expect(
      expectRefusal(await updateHouseholdSettings(householdInput({ timezone: "Mars/Olympus" }))),
    ).toBe("invalid_request");
  });

  it("refuses a malformed delivery time rather than storing an instant", async () => {
    expect(
      expectRefusal(await updateHouseholdSettings(householdInput({ deliveryTime: "9am" }))),
    ).toBe("invalid_request");
  });
});

describe("display colours and notify devices", () => {
  it("saves a lowercase hex colour and clears back to the default", async () => {
    unwrap(await updateDisplayColor({ userId: world.user.id, displayColor: "#2f5fd0" }));
    expect(
      world.handle.db.select().from(user).where(eq(user.id, world.user.id)).get()?.displayColor,
    ).toBe("#2f5fd0");

    unwrap(await updateDisplayColor({ userId: world.user.id, displayColor: null }));
    expect(
      world.handle.db.select().from(user).where(eq(user.id, world.user.id)).get()?.displayColor,
    ).toBeNull();
  });

  it("refuses anything that is not a lowercase #rrggbb, before it can reach CSS", async () => {
    for (const colour of ["#2F5FD0", "red", "#fff", "javascript:alert(1)"]) {
      expect(
        expectRefusal(await updateDisplayColor({ userId: world.user.id, displayColor: colour })),
        colour,
      ).toBe("invalid_request");
    }
  });

  it("reconnects a missing phone only to a currently listed free destination for the reviewed recipient", async () => {
    const { handle, user } = world;
    const service = "notify.mobile_app_former";
    const { deviceId } = unwrap(await addNotifyDevice({ userId: user.id, label: "Old phone", notifyService: service, haDeviceName: "Original" }));
    unwrap(await setNotifyDeviceActive({ deviceId, isActive: false }));
    const replace = { id: deviceId, active: false, service };
    const next = { expectedOwner: user.id, userId: user.id, label: "New phone",
      notifyService: "notify.mobile_app_current", checked: true, replace };
    const rejected = async (value: typeof next) => expect(expectRefusal(await addNotifyDevice(value))).toBe("notify_directory_changed");
    await rejected(next);
    writeIntegrationStatus(handle, { state: "subscribed", heartbeatAtMs: nowMs() });
    const phones = { mobile_app_current: {}, mobile_app_another: {} };
    storePhoneServices(handle.db, { notify: { ...phones, mobile_app_former: {} } }, nowMs());
    await rejected(next);
    storePhoneServices(handle.db, { notify: phones }, nowMs());
    await rejected({ ...next, expectedOwner: "other-account" });
    await rejected({ ...next, replace: { ...replace, active: true } });
    await rejected({ ...next, notifyService: "notify.mobile_app_gone" });
    await rejected({ ...next, notifyService: "notify.notify" });
    const taken = unwrap(await addNotifyDevice({ ...next, replace: undefined, notifyService: "notify.mobile_app_another" }));
    unwrap(await setNotifyDeviceActive({ deviceId: taken.deviceId, isActive: false }));
    expect(expectRefusal(await addNotifyDevice({ ...next, notifyService: "notify.mobile_app_another" }))).toBe("notify_service_taken");
    expect(unwrap(await addNotifyDevice(next)).deviceId).toBe(deviceId);
    expect(handle.db.select().from(userNotifyDevice).where(eq(userNotifyDevice.id, deviceId)).get())
      .toMatchObject({ userId: user.id, isActive: false, label: next.label, notifyService: next.notifyService, haDeviceName: null });
    await rejected({ ...next, notifyService: "notify.mobile_app_absent" });
  });

  it("registers a phone and mutes it without deleting it", async () => {
    const { deviceId } = unwrap(
      await addNotifyDevice({
        userId: world.user.id,
        label: "Lucas iPhone",
        notifyService: "notify.mobile_app_fixture_one",
        haDeviceName: "Lucas iPhone",
      }),
    );
    unwrap(await setNotifyDeviceActive({ deviceId, isActive: false }));
    const row = world.handle.db
      .select()
      .from(userNotifyDevice)
      .where(eq(userNotifyDevice.id, deviceId))
      .get();
    expect(row?.isActive).toBe(false);
    expect(row?.haDeviceName).toBe("Lucas iPhone");
  });

  it.each(["register", "unmute"] as const)("resolves only the repaired recipient alert on %s", async (repair) => {
    const member = seedUser(world.handle, { username: "member", name: "Other Member" });
    const addPhone = () => addNotifyDevice({
      userId: world.user.id,
      label: "Fixture phone",
      notifyService: "notify.mobile_app_fixture_phone",
    });
    const paused = repair === "unmute" ? unwrap(await addPhone()).deviceId : null;
    if (paused !== null) unwrap(await setNotifyDeviceActive({ deviceId: paused, isActive: false }));

    const [own, other] = writeTx(world.handle.db, (tx) => [world.user.id, member.id].map((id) =>
      raiseAppAlert(tx, { clock: systemClock, tz: "Europe/Helsinki", actorUserId: null, actorKind: "worker" }, {
        kind: "notify_device_missing",
        severity: "warning",
        title: "No notification device",
        entityTable: "user",
        entityId: id,
        dedupeKey: `notify_device_missing:${id}`,
      }),
    ));
    const readAlert = (id: string) => world.handle.db.select().from(appAlert).where(eq(appAlert.id, id)).get();
    unwrap(await acknowledgeAlert({ alertId: own! }));

    if (paused === null) unwrap(await addPhone());
    else unwrap(await setNotifyDeviceActive({ deviceId: paused, isActive: true }));

    expect(readAlert(own!)?.resolvedAtMs).not.toBeNull();
    expect(readAlert(own!)?.acknowledgedBy).toBe(world.user.id);
    expect(readAlert(other!)?.resolvedAtMs).toBeNull();
  });

  it("refuses the same notification service twice, because one phone reaches one person", async () => {
    unwrap(
      await addNotifyDevice({
        userId: world.user.id,
        label: "Lucas iPhone",
        notifyService: "notify.mobile_app_fixture_one",
      }),
    );
    expect(
      expectRefusal(
        await addNotifyDevice({
          userId: world.user.id,
          label: "The same phone again",
          notifyService: "notify.mobile_app_fixture_one",
        }),
      ),
    ).toBe("notify_service_taken");
  });

  it("refuses a service name Home Assistant would not accept", async () => {
    expect(
      expectRefusal(
        await addNotifyDevice({
          userId: world.user.id,
          label: "Wrong",
          notifyService: "mobile_app_fixture_one",
        }),
      ),
    ).toBe("invalid_request");
  });

  it("removes a device when it is genuinely gone", async () => {
    const { deviceId } = unwrap(
      await addNotifyDevice({
        userId: world.user.id,
        label: "Old phone",
        notifyService: "notify.mobile_app_old_phone",
      }),
    );
    unwrap(await removeNotifyDevice({ deviceId }));
    expect(world.handle.db.select().from(userNotifyDevice).all()).toHaveLength(0);
  });
});

describe("acknowledgeAlert", () => {
  it("records who saw it without resolving it", async () => {
    const alert = writeTx(world.handle.db, (tx) =>
      raiseAlert(
        tx,
        {
          clock: systemClock,
          tz: "Europe/Helsinki",
          actorUserId: world.user.id,
          actorKind: "user",
        },
        {
          kind: "low_stock",
          severity: "warning",
          title: "Low on filters",
          dedupeKey: "low_stock:test",
        },
      ),
    );

    unwrap(await acknowledgeAlert({ alertId: alert.id }));
    const row = world.handle.db.select().from(appAlert).where(eq(appAlert.id, alert.id)).get();
    expect(row?.acknowledgedBy).toBe(world.user.id);
    expect(row?.acknowledgedAtMs).not.toBeNull();
    // Still unresolved: only the condition going away resolves it.
    expect(row?.resolvedAtMs).toBeNull();
  });

  it("acknowledges one exact routine card and refuses a stale or unsafe selection", async () => {
    const db = world.handle.db;
    const add = (id: string, role: "power" | "control" = "power") => {
      const assetId = seedAsset(world);
      writeTx(db, tx => {
        const linkId = newId();
        tx.insert(assetHaLink).values({ id: linkId, assetId, linkKind: "entity", role, linkState: "missing",
          createdAtMs: 1, updatedAtMs: 1 }).run();
        tx.insert(appAlert).values({ id, title: "Removed connection", kind: "ha_link_missing",
          severity: "warning", entityTable: "asset_ha_link", entityId: linkId,
          dedupeKey: `ha_link_missing:${linkId}`, firstSeenAtMs: 1, lastSeenAtMs: 1 }).run();
      });
    };
    add("one"); add("two"); add("control", "control"); add("newer");
    const mark = (...alertIds: string[]) => acknowledgeAlert({ routineConnections: true, alertIds });
    for (const ids of [["one", "two"], ["one", "two", "control"], ["one", "two", "two"]]) {
      expect(expectRefusal(await mark(...ids))).toBe("alert_group_changed");
    }
    const seen = () => db.select().from(appAlert).all().filter(a => a.acknowledgedBy !== null);
    expect(seen()).toHaveLength(0);
    const page = { routineConnections: true, alertIds: ["one", "two", "newer"] } as const;
    expect(expectRefusal(await acknowledgeAlert({ ...page, page: 2 }))).toBe("alert_group_changed");
    unwrap(await mark(...page.alertIds));
    expect(seen().map(a => a.id).sort()).toEqual(["newer", "one", "two"]);
    expect(seen().every(a => a.resolvedAtMs === null)).toBe(true);
    expect(db.select().from(auditLog).where(eq(auditLog.action, "acknowledged")).all()).toHaveLength(3);
  });

  it("marks only the displayed warnings on one unit, once, without resolving them or hiding later warnings", async () => {
    const db = world.handle.db;
    const assetId = seedAsset(world);
    const other = seedAsset(world);
    const ids = ["visible-one", "visible-two", "later", "neighbour", "resolved", "error"];
    writeTx(db, tx => {
      for (const id of ids) {
        const linkId = newId();
        tx.insert(assetHaLink).values({ id: linkId, assetId: id === "neighbour" ? other : assetId,
          linkKind: "entity", role: "power", linkState: "missing", createdAtMs: 1, updatedAtMs: 1 }).run();
        tx.insert(appAlert).values({ id, title: "Removed connection", kind: "ha_link_missing",
          severity: id === "error" ? "error" : "warning", entityTable: "asset_ha_link", entityId: linkId,
          dedupeKey: `ha_link_missing:${linkId}`, firstSeenAtMs: 1, lastSeenAtMs: 1,
          resolvedAtMs: id === "resolved" ? 2 : null }).run();
      }
    });
    const read = () => db.select().from(appAlert).all().filter(a => a.acknowledgedBy !== null);
    for (const id of ["neighbour", "unknown", "visible-one", "error"]) {
      expect(expectRefusal(await acknowledgeAlert({ assetId, alertIds: ["visible-one", id] }))).toBe("alert_group_changed");
    }
    const input = { assetId, alertIds: ["visible-one", "visible-two", "resolved"] };
    mocks.userId.current = null;
    expect(expectRefusal(await acknowledgeAlert(input))).toBe("unauthorized");
    mocks.userId.current = world.user.id;
    expect(read()).toHaveLength(0);
    unwrap(await acknowledgeAlert(input));
    const first = read();
    expect(first.map(a => a.id).sort()).toEqual(["visible-one", "visible-two"]);
    expect(first.every(a => a.resolvedAtMs === null && a.acknowledgedBy === world.user.id)).toBe(true);
    unwrap(await acknowledgeAlert(input));
    unwrap(await acknowledgeAlert({ alertId: "visible-two" }));
    expect(read()).toEqual(first);
    expect(db.select().from(auditLog).where(eq(auditLog.action, "acknowledged")).all()).toHaveLength(2);
  });

  it("refuses an alert that does not exist", async () => {
    expect(expectRefusal(await acknowledgeAlert({ alertId: "nope" }))).toBe("not_found");
  });
});

function areaRoomChoice(haId: string, locationId = world.locationId) {
  const { areas, rooms } = areaMatchOptions(world.handle.db);
  const { sourceKey, decisionKey } = areas.find(row => row.haId === haId)!;
  const { reviewKey } = rooms.find(row => row.value === locationId)!;
  return { haId, sourceKey, decisionKey, locationId, locationKey: reviewKey };
}

describe("location mappings", () => {
  function seedArea(name: string): string {
    const areaId = newId();
    const at = nowMs();
    writeTx(world.handle.db, (tx) => {
      tx.insert(haArea).values({ areaId, name, lastSeenMs: at }).run();
    });
    return areaId;
  }

  function reviewed(haId: string, decision: "confirm" | "reject" | "clear", targetId = world.locationId) {
    const { db } = world.handle;
    const locations = listMappingLocations(db);
    const row = listLocationMappings(db, locations).find(item => item.haId === haId)!;
    const choice = decision === "clear" ? null : locations.find(item => item.value === targetId)!;
    return {
      haKind: row.haKind, haId, decision, locationId: choice?.value,
      review: {
        accountId: world.user.id, sourceKey: row.sourceKey, decisionKey: row.decisionKey,
        locationKey: choice?.reviewKey ?? null,
      },
    };
  }

  function seedFloor() {
    const floorId = newId(), targetId = newId();
    writeTx(world.handle.db, (tx) => {
      tx.insert(haFloor).values({ floorId, name: "Upper", level: 1, lastSeenMs: 1 }).run();
      tx.insert(location).values({
        id: targetId, kind: "floor", name: "Upper", slug: "upper", parentId: world.propertyId,
        floorLevel: 1, createdAtMs: 1, updatedAtMs: 1,
      }).run();
    });
    return { floorId, targetId };
  }

  async function areaBatch() {
    const { db } = world.handle;
    const first = seedArea("Autotalli"), second = seedArea("Bench"), floorId = newId(), roomId = newId();
    writeTx(db, tx => {
      tx.insert(haFloor).values({ floorId, name: "Upper", level: 1, lastSeenMs: 1 }).run();
      tx.update(haArea).set({ floorId }).where(eq(haArea.areaId, second)).run();
      tx.update(location).set({ kind: "room" }).where(eq(location.id, world.locationId)).run();
      tx.insert(location).values({ id: roomId, name: "Workshop", slug: "workshop", kind: "room",
        parentId: world.propertyId, createdAtMs: 1, updatedAtMs: 1 }).run();
    });
    expect(unwrap(await refreshMappingSuggestions({})).added).toBe(1);
    const matches = [areaRoomChoice(first), areaRoomChoice(second, roomId)];
    return { db, first, second, roomId, input: { accountId: world.user.id, matches } };
  }

  it("confirms suggested and undecided areas together and replays without rewriting or moving equipment", async () => {
    const { db, first, second, roomId, input } = await areaBatch();
    expect(areaMatchOptions(db).areas).toEqual([
      expect.objectContaining({ haId: first, label: "Autotalli", hint: "No floor" }),
      expect.objectContaining({ haId: second, label: "Bench", hint: "Upper" }),
    ]);
    seedAsset(world);
    writeTx(db, tx => tx.update(haArea).set({ lastSeenMs: nowMs() + 1 }).run());
    const registry = db.select().from(haArea).all(), equipment = db.select().from(asset).all();
    const before = db.select().from(auditLog).all();
    expect(unwrap(await confirmAreaRooms(input))).toEqual({ ok: true, count: 2 });
    const saved = db.select().from(locationMapping).all(), audits = db.select().from(auditLog).all();
    expect(saved).toHaveLength(2);
    for (const [haId, locationId] of [[first, world.locationId], [second, roomId]]) {
      expect(saved).toContainEqual(expect.objectContaining({ haId, locationId, source: "confirmed",
        decidedBy: world.user.id, matchReason: "manual", confidence: null }));
    }
    expect(audits).toHaveLength(before.length + 2);
    expect(areaMatchOptions(db)).toEqual({ areas: [], rooms: [] });
    expect(adoptionRooms(db)).toHaveLength(2);
    expect(unwrap(await confirmAreaRooms(input)).count).toBe(2);
    expect(db.select().from(locationMapping).all()).toEqual(saved);
    expect(db.select().from(auditLog).all()).toEqual(audits);
    expect(db.select().from(haArea).all()).toEqual(registry);
    expect(db.select().from(asset).all()).toEqual(equipment);
    expect(db.select().from(assetHaLink).all()).toEqual([]);
    unwrap(await decideLocationMapping(reviewed(second, "clear")));
    expect(expectRefusal(await confirmAreaRooms(input))).toBe("mapping_changed");
    expect(db.select().from(locationMapping).all()).toHaveLength(1);
  });

  it("requires the reviewing account and distinct reviewed areas and rooms", async () => {
    const { db, input } = await areaBatch();
    const a = input.matches[0]!, b = input.matches[1]!;
    for (const matches of [[], [a, { ...b, haId: a.haId }], [a, { ...b, locationId: a.locationId }],
      [{ ...a, decisionKey: null }], [{ ...a, sourceKey: "" }], [{ ...a, decision: "clear" }]]) {
      expect(expectRefusal(await confirmAreaRooms({ ...input, matches }))).toBe("invalid_request");
    }
    expect(expectRefusal(await confirmAreaRooms({ ...input, accountId: newId() }))).toBe("account_changed");
    mocks.userId.current = null;
    expect(expectRefusal(await confirmAreaRooms(input))).toBe("unauthorized");
    expect(db.select().from(locationMapping).all().map(row => row.source)).toEqual(["suggested"]);
  });

  it("rejects every row if the second room, HA floor or decision changed", async () => {
    const { db, second, roomId, input } = await areaBatch();
    writeTx(db, tx => tx.update(location).set({ name: "Study" }).where(eq(location.id, roomId)).run());
    expect(expectRefusal(await confirmAreaRooms(input))).toBe("mapping_location_changed");
    const fresh = { ...input, matches: [input.matches[0]!, areaRoomChoice(second, roomId)] };
    unwrap(await decideLocationMapping(reviewed(second, "reject", roomId)));
    expect(areaMatchOptions(db).areas.some(row => row.haId === second)).toBe(false);
    expect(expectRefusal(await confirmAreaRooms(fresh))).toBe("mapping_changed");
    unwrap(await decideLocationMapping(reviewed(second, "clear")));
    expect(expectRefusal(await confirmAreaRooms(fresh))).toBe("mapping_changed");
    const cleared = { ...input, matches: [input.matches[0]!, areaRoomChoice(second, roomId)] };
    writeTx(db, tx => tx.update(haFloor).set({ level: 2 }).run());
    expect(expectRefusal(await confirmAreaRooms(cleared))).toBe("mapping_changed");
    writeTx(db, tx => tx.update(haFloor).set({ removedAtMs: nowMs() }).run());
    expect(areaMatchOptions(db).areas.some(row => row.haId === second)).toBe(false);
    expect(expectRefusal(await confirmAreaRooms(cleared))).toBe("mapping_changed");
    expect(db.select().from(locationMapping).all().map(row => row.source)).toEqual(["suggested"]);
  });

  it("protects rooms claimed by another area even if that area is no longer visible", async () => {
    const { db, input, roomId } = await areaBatch();
    const other = seedArea("Other");
    unwrap(await decideLocationMapping(reviewed(other, "confirm", roomId)));
    writeTx(db, tx => tx.update(haArea).set({ removedAtMs: 10 }).where(eq(haArea.areaId, other)).run());
    const options = areaMatchOptions(db);
    expect(options.areas.some(area => area.haId === other)).toBe(false);
    expect(options.rooms.map(room => room.value)).toEqual([world.locationId]);
    const before = db.select().from(locationMapping).all();
    expect(expectRefusal(await confirmAreaRooms(input))).toBe("mapping_location_taken");
    expect(db.select().from(locationMapping).all()).toEqual(before);
  });

  it("distinguishes duplicate areas and refuses stale parent rooms and zones even with current picker keys", async () => {
    const { db, first, input } = await areaBatch();
    const twin = seedArea(" AUTOTALLI ");
    const options = areaMatchOptions(db);
    const twins = options.areas.filter(area => area.haId === first || area.haId === twin);
    expect(new Set(twins.map(area => area.hint)).size).toBe(2);
    const match = input.matches[0]!;
    const save = (choice: typeof match) => confirmAreaRooms({ accountId: world.user.id, matches: [choice] });
    expect(expectRefusal(await save({ ...match, haId: twin }))).toBe("mapping_changed");
    writeTx(db, tx => tx.update(location).set({ needsReconciliation: true }).where(eq(location.id, world.propertyId)).run());
    expect(areaMatchOptions(db).rooms).toEqual([]);
    expect(expectRefusal(await save(match))).toBe("mapping_location_changed");
    writeTx(db, tx => {
      tx.update(location).set({ needsReconciliation: false }).where(eq(location.id, world.propertyId)).run();
      tx.update(location).set({ kind: "zone" }).where(eq(location.id, world.locationId)).run();
    });
    const locationKey = listMappingLocations(db, [world.locationId])[0]!.reviewKey;
    expect(expectRefusal(await save({ ...match, locationKey }))).toBe("mapping_location_changed");
    expect(db.select().from(locationMapping).all().map(row => row.source)).toEqual(["suggested"]);
  });

  it("allows identical reviewed retries without rewriting decisions or adding audit entries", async () => {
    const { db } = world.handle;
    const area = seedArea("Autotalli");
    unwrap(await refreshMappingSuggestions({}));
    for (const decision of ["confirm", "reject", "clear"] as const) {
      const request = reviewed(area, decision);
      unwrap(await decideLocationMapping(request));
      const saved = db.select().from(locationMapping).all();
      expect(saved.map(row => row.source)).toEqual(decision === "clear" ? [] : [decision === "confirm" ? "confirmed" : "rejected"]);
      const audits = db.select().from(auditLog).all();
      unwrap(await decideLocationMapping(request));
      expect(db.select().from(locationMapping).all()).toEqual(saved);
      expect(db.select().from(auditLog).all()).toEqual(audits);
    }
  });

  it("protects the reviewed decision through changes, clears and recreation", async () => {
    const area = seedArea("Garage");
    const confirm = reviewed(area, "confirm"), reject = reviewed(area, "reject");
    unwrap(await decideLocationMapping(confirm));
    expect(expectRefusal(await decideLocationMapping(reject))).toBe("mapping_changed");
    const clear = reviewed(area, "clear");
    unwrap(await decideLocationMapping({ haKind: "area", haId: area, decision: "reject" }));
    expect(expectRefusal(await decideLocationMapping(clear))).toBe("mapping_changed");
    expect(expectRefusal(await decideLocationMapping(confirm))).toBe("mapping_changed");
    unwrap(await decideLocationMapping(reviewed(area, "clear")));
    expect(expectRefusal(await decideLocationMapping(confirm))).toBe("mapping_changed");
    unwrap(await decideLocationMapping(reviewed(area, "confirm")));
    expect(expectRefusal(await decideLocationMapping(clear))).toBe("mapping_changed");
    expect(world.handle.db.select().from(locationMapping).get()?.source).toBe("confirmed");
  });

  it("rejects incomplete reviews and a change of signed-in account on all decisions", async () => {
    const area = seedArea("Garage");
    const input = reviewed(area, "confirm");
    expect(expectRefusal(await decideLocationMapping({ ...input, locationId: null }))).toBe("invalid_request");
    expect(expectRefusal(await decideLocationMapping({ ...input, decision: "clear" }))).toBe("invalid_request");
    expect(expectRefusal(await decideLocationMapping({ ...input, review: { ...input.review, sourceKey: "" } }))).toBe("invalid_request");
    unwrap(await decideLocationMapping(input));
    mocks.userId.current = seedUser(world.handle, { username: "other-member", name: "Other Member" }).id;
    for (const decision of ["confirm", "reject", "clear"] as const) {
      expect(expectRefusal(await decideLocationMapping(reviewed(area, decision)))).toBe("account_changed");
    }
    expect(world.handle.db.select().from(locationMapping).get()?.source).toBe("confirmed");
  });

  it("checks source identity, name, presence and parent without blocking normal syncs", async () => {
    const { db } = world.handle;
    const area = seedArea("Garage"), other = seedArea("Garage");
    const { floorId } = seedFloor();
    const input = reviewed(area, "confirm");
    expect(expectRefusal(await decideLocationMapping({ ...input, haId: other }))).toBe("mapping_changed");
    writeTx(db, tx => tx.update(haArea).set({ lastSeenMs: nowMs() + 1 }).run());
    unwrap(await decideLocationMapping(input));
    const clear = reviewed(area, "clear");
    writeTx(db, tx => tx.update(haArea).set({ floorId }).run());
    expect(expectRefusal(await decideLocationMapping(clear))).toBe("mapping_changed");
    const moved = reviewed(area, "clear");
    writeTx(db, tx => tx.update(haFloor).set({ name: "Renamed" }).run());
    expect(expectRefusal(await decideLocationMapping(moved))).toBe("mapping_changed");
    writeTx(db, tx => tx.update(haFloor).set({ removedAtMs: nowMs() }).run());
    expect(expectRefusal(await decideLocationMapping(reviewed(area, "clear")))).toBe("mapping_changed");
    writeTx(db, tx => tx.update(haArea).set({ floorId: null, name: "Workshop" }).run());
    expect(expectRefusal(await decideLocationMapping(clear))).toBe("mapping_changed");
    const renamed = reviewed(area, "reject");
    writeTx(db, tx => tx.update(haArea).set({ removedAtMs: nowMs() }).run());
    expect(expectRefusal(await decideLocationMapping(renamed))).toBe("mapping_changed");
    expect(db.select().from(locationMapping).get()?.source).toBe("confirmed");
  });

  it("rechecks the selected location, its parent and the location behind a saved decision", async () => {
    const { db } = world.handle;
    const area = seedArea("Garage");
    const input = reviewed(area, "confirm");
    writeTx(db, tx => tx.update(location).set({ name: "Renamed" }).where(eq(location.id, world.propertyId)).run());
    expect(expectRefusal(await decideLocationMapping(input))).toBe("mapping_location_changed");
    unwrap(await decideLocationMapping(reviewed(area, "confirm")));
    const clear = reviewed(area, "clear"), reject = reviewed(area, "reject");
    writeTx(db, tx => tx.update(location).set({ name: "Workshop" }).where(eq(location.id, world.locationId)).run());
    expect(expectRefusal(await decideLocationMapping(reject))).toBe("mapping_location_changed");
    expect(expectRefusal(await decideLocationMapping(clear))).toBe("mapping_changed");
    expect(db.select().from(locationMapping).get()?.source).toBe("confirmed");
  });

  it("guards incompatible locations, changed floor levels and competing area confirmations", async () => {
    const first = seedArea("Garage"), second = seedArea("Workshop");
    const { floorId, targetId } = seedFloor();
    expect(expectRefusal(await decideLocationMapping(reviewed(first, "confirm", world.propertyId)))).toBe("mapping_location_kind");
    expect(expectRefusal(await decideLocationMapping(reviewed(floorId, "confirm")))).toBe("mapping_location_kind");
    const floor = reviewed(floorId, "confirm", targetId);
    writeTx(world.handle.db, tx => tx.update(haFloor).set({ level: 2 }).run());
    expect(expectRefusal(await decideLocationMapping(floor))).toBe("mapping_changed");
    unwrap(await decideLocationMapping(reviewed(floorId, "confirm", targetId)));
    const competing = reviewed(second, "confirm");
    unwrap(await decideLocationMapping(reviewed(first, "confirm")));
    expect(expectRefusal(await decideLocationMapping(competing))).toBe("mapping_location_taken");
    expect(world.handle.db.select().from(locationMapping).all()).toHaveLength(2);
  });

  it("lists an HA area with no decision as undecided", () => {
    seedArea("Autotalli");
    const rows = listLocationMappings(world.handle.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.source).toBeNull();
    expect(rows[0]?.locationId).toBeNull();
  });

  it("suggests an exact name match but never confirms it", async () => {
    seedArea("Autotalli");
    const { added } = unwrap(await refreshMappingSuggestions({}));
    expect(added).toBe(1);
    const row = world.handle.db.select().from(locationMapping).get();
    expect(row?.source).toBe("suggested");
    expect(row?.decidedAtMs).toBeNull();
  });

  it("confirms a mapping and attributes the decision", async () => {
    const areaId = seedArea("Autotalli");
    unwrap(
      await decideLocationMapping({
        haKind: "area",
        haId: areaId,
        locationId: world.locationId,
        decision: "confirm",
      }),
    );
    const row = world.handle.db.select().from(locationMapping).get();
    expect(row?.source).toBe("confirmed");
    expect(row?.decidedBy).toBe(world.user.id);
    expect(row?.matchReason).toBe("manual");
    // A decision replaces the suggester's confidence rather than keeping a stale number.
    expect(row?.confidence).toBeNull();
  });

  it("keeps a rejection, so the suggester does not re-propose it", async () => {
    const areaId = seedArea("Autotalli");
    unwrap(
      await decideLocationMapping({
        haKind: "area",
        haId: areaId,
        locationId: world.locationId,
        decision: "reject",
      }),
    );
    const { added } = unwrap(await refreshMappingSuggestions({}));
    expect(added).toBe(0);
    expect(world.handle.db.select().from(locationMapping).get()?.source).toBe("rejected");
  });

  it("cannot overwrite a confirmation by re-running the suggester", async () => {
    const areaId = seedArea("Autotalli");
    unwrap(
      await decideLocationMapping({
        haKind: "area",
        haId: areaId,
        locationId: world.locationId,
        decision: "confirm",
      }),
    );
    unwrap(await refreshMappingSuggestions({}));
    expect(world.handle.db.select().from(locationMapping).get()?.source).toBe("confirmed");
  });

  it("refuses to confirm with no location chosen", async () => {
    const areaId = seedArea("Autotalli");
    expect(
      expectRefusal(
        await decideLocationMapping({ haKind: "area", haId: areaId, decision: "confirm" }),
      ),
    ).toBe("confirm_needs_location");
  });

  it("refuses to map an HA area onto a floor", async () => {
    const areaId = seedArea("Autotalli");
    const at = nowMs();
    const floorLocationId = newId();
    writeTx(world.handle.db, (tx) => {
      tx.insert(haFloor).values({ floorId: newId(), name: "Ground", lastSeenMs: at }).run();
      tx.insert(location)
        .values({
          id: floorLocationId,
          kind: "floor",
          parentId: world.propertyId,
          name: "Ground",
          slug: "ground",
          floorLevel: 0,
          createdAtMs: at,
          updatedAtMs: at,
        })
        .run();
    });
    // An HA area is a room-sized thing; pairing one with a floor would put every new device on a
    // whole storey.
    expect(
      expectRefusal(
        await decideLocationMapping({
          haKind: "area",
          haId: areaId,
          locationId: floorLocationId,
          decision: "confirm",
        }),
      ),
    ).toBe("area_mapped_to_floor");
  });

  it("clears a decision entirely", async () => {
    const areaId = seedArea("Autotalli");
    unwrap(
      await decideLocationMapping({
        haKind: "area",
        haId: areaId,
        locationId: world.locationId,
        decision: "confirm",
      }),
    );
    unwrap(await decideLocationMapping({ haKind: "area", haId: areaId, decision: "clear" }));
    expect(world.handle.db.select().from(locationMapping).all()).toHaveLength(0);
  });
});

describe("importHaDevice", () => {
  // A counter rather than a slice of the id: UUIDv7 shares a timestamp prefix, so two devices
  // created in the same millisecond would collide on the entity id the schema enforces.
  let seq = 0;

  function seedDevice(options: { entryType?: string | null; areaId?: string | null } = {}): {
    deviceId: string;
    registryId: string;
  } {
    seq += 1;
    const deviceId = newId();
    const registryId = newId();
    const at = nowMs();
    writeTx(world.handle.db, (tx) => {
      tx.insert(haDevice)
        .values({
          deviceId,
          name: "Parmair MAC 120",
          manufacturer: "Parmair",
          model: "MAC 120",
          areaId: options.areaId ?? null,
          entryType: options.entryType ?? null,
          firstSeenMs: at,
          lastSeenMs: at,
        })
        .run();
      tx.insert(haEntity)
        .values({
          registryId,
          entityId: `sensor.mac120_${seq}_filter`,
          uniqueId: `unique-${seq}`,
          platform: "modbus",
          deviceId,
          domain: "binary_sensor",
          firstSeenMs: at,
          lastSeenMs: at,
        })
        .run();
    });
    return { deviceId, registryId };
  }

  function reviewFor(deviceId: string, assetId: string) {
    const db = world.handle.db;
    const device = browseRegistry(db, { query: "", includeHidden: false }).groups
      .flatMap(floor => floor.areas.flatMap(area => area.devices)).find(row => row.deviceId === deviceId)!;
    const target = importTargets(db).find(row => row.value === assetId)!;
    return { accountId: world.user.id, source: null, locationId: null, service: false,
      linkedAssetId: device.linkedAssetId, deviceKey: device.reviewKey, targetKey: target.reviewKey };
  }

  it("keeps duplicate unit references and ranking hints independent of the reviewed target", async () => {
    const db = world.handle.db;
    const first = seedAsset(world, { name: "Garage meter" });
    const { deviceId } = seedDevice();
    writeTx(db, tx => {
      tx.update(location).set({ kind: "room" }).where(eq(location.id, world.locationId)).run();
      tx.update(asset).set({ manufacturer: "MeterCo", modelName: "X-2", serialNumber: "private-serial" })
        .where(eq(asset.id, first)).run();
    });
    const original = importTargets(db, first)[0]!;
    expect(original.roomId).toBe(world.locationId);
    expect(original.product).toBeTruthy();
    expect(original.reference).toBeUndefined();
    expect(JSON.stringify(original)).not.toContain("private-serial");

    const second = seedAsset(world, { name: "GARAGE  Meter", status: "planned" });
    const targets = importTargets(db);
    const main = targets.find(row => row.value === first)!;
    const twin = targets.find(row => row.value === second)!;
    expect(main.reference).toBe(`Ref …${first.slice(-8)}`);
    expect(main.hint).toContain(main.reference);
    expect(twin.hint).toContain(`Planned · Ref …${second.slice(-8)}`);
    expect(main.reviewKey).toBe(original.reviewKey);
    const reviewed = reviewFor(deviceId, first);
    const result = unwrap(await importHaDevice({ deviceId, name: "Meter", category: "other",
      existingAssetId: first, review: reviewed }));
    expect(result).toMatchObject({ created: false, assetId: first });
    expect(db.select().from(assetHaLink).all().map(row => row.assetId)).toEqual([first]);
  });

  it("counts missing connections by current unit without changing its import review key", async () => {
    const db = world.handle.db;
    const { deviceId, registryId } = seedDevice();
    const id = seedAsset(world);
    unwrap(await importHaDevice({ deviceId, name: "Monitor", category: "other", existingAssetId: id,
      entities: [{ registryId, role: "status" }], review: reviewFor(deviceId, id) }));
    const original = importTargets(db, id)[0]!;
    expect(original.missingCount).toBeUndefined();
    const repairs = () => importTargets(db).filter(unit => unit.missingCount);
    const twin = seedAsset(world, { status: "planned" });
    writeTx(db, tx => {
      tx.update(assetHaLink).set({ linkState: "missing" }).where(eq(assetHaLink.assetId, id)).run();
      tx.update(haDevice).set({ removedAtMs: nowMs() }).where(eq(haDevice.deviceId, deviceId)).run();
    });
    expect(repairs()).toMatchObject([{ value: id, missingCount: 2, reviewKey: original.reviewKey,
      reference: `Ref …${id.slice(-8)}` }]);
    writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "retired" })
      .where(eq(assetHaLink.haEntityRegistryId, registryId)).run());
    expect(repairs()).toMatchObject([{ value: id, missingCount: 1, reviewKey: original.reviewKey }]);
    writeTx(db, tx => tx.update(asset).set({ replacedByAssetId: twin }).where(eq(asset.id, id)).run());
    expect(repairs()).toEqual([]);
    writeTx(db, tx => tx.update(asset).set({ replacedByAssetId: null, status: "removed" }).where(eq(asset.id, id)).run());
    expect(repairs()).toEqual([]);
  });

  it("only ranks current physical rooms and known products", () => {
    const db = world.handle.db;
    const id = seedAsset(world);
    const current = () => importTargets(db, id)[0]!;
    expect(current().roomId).toBeUndefined(); // A zone has a location but is not a room.
    writeTx(db, tx => {
      tx.update(location).set({ kind: "room", needsReconciliation: true }).where(eq(location.id, world.locationId)).run();
      tx.update(asset).set({ manufacturer: "Unknown", modelName: "X-2" }).where(eq(asset.id, id)).run();
    });
    expect(current().roomId).toBeUndefined();
    expect(current().product).toBeUndefined();
    writeTx(db, tx => {
      tx.update(location).set({ needsReconciliation: false }).where(eq(location.id, world.locationId)).run();
      tx.update(asset).set({ manufacturer: "MeterCo", isVirtual: true }).where(eq(asset.id, id)).run();
    });
    expect(current().roomId).toBeUndefined();
    expect(current().product).toBeUndefined();
  });

  it("counts only new connections and never audits an unchanged whole-device link", async () => {
    const { deviceId, registryId } = seedDevice();
    const existingAssetId = seedAsset(world);
    const input = { deviceId, name: "Monitor", category: "other", existingAssetId };
    const db = world.handle.db;
    unwrap(await importHaDevice({ ...input, review: reviewFor(deviceId, existingAssetId) }));
    const review = reviewFor(deviceId, existingAssetId);
    const before = db.select().from(auditLog).all();
    expect(expectRefusal(await importHaDevice({ ...input, review }))).toBe("ha_import_empty");
    expect(db.select().from(auditLog).all()).toEqual(before);
    const added = unwrap(await importHaDevice({ ...input, review, entities: [{ registryId, role: "status" }] }));
    expect(added.linkCount).toBe(1);
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.assetId, existingAssetId)).all()).toHaveLength(2);
    expect(readDeviceEntities(db, deviceId, { includeHidden: false })[0]?.linkedAssetIds).toEqual([existingAssetId]);
  });

  it("reviews all units sharing hardware, including reading-only connections and a changed target", async () => {
    const { deviceId, registryId } = seedDevice();
    const first = seedAsset(world, { name: "A" });
    const second = seedAsset(world, { name: "B" });
    const removed = seedAsset(world, { name: "Old unit", status: "removed" });
    const input = { deviceId, name: "Monitor", category: "other", existingAssetId: first };
    const db = world.handle.db;
    expect(importTargets(db).some(target => target.value === removed)).toBe(false);
    const firstReview = reviewFor(deviceId, first);
    unwrap(await importHaDevice({ ...input, review: firstReview, linkDevice: false,
      entities: [{ registryId, role: "status" }] }));
    expect(expectRefusal(await importHaDevice({ ...input, review: firstReview }))).toBe("ha_import_changed");
    const single = reviewFor(deviceId, first);
    unwrap(await importHaDevice({ ...input, existingAssetId: second, review: reviewFor(deviceId, second) }));
    const shared = reviewFor(deviceId, first);
    expect(shared.linkedAssetId).toBe(single.linkedAssetId);
    expect(expectRefusal(await importHaDevice({ ...input, review: single }))).toBe("ha_import_changed");
    writeTx(db, tx => tx.update(asset).set({ locationId: null }).where(eq(asset.id, first)).run());
    expect(expectRefusal(await importHaDevice({ ...input, review: shared }))).toBe("ha_import_changed");
    const reviewed = reviewFor(deviceId, first);
    writeTx(db, tx => tx.update(haEntity).set({ liveState: "unknown" }).where(eq(haEntity.registryId, registryId)).run());
    expect(unwrap(await importHaDevice({ ...input, review: reviewed })).linkCount).toBe(1);
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.assetId, first)).all()).toHaveLength(2);
  });

  it("finds shared hardware by each linked unit and combines its name with a visible reading", async () => {
    const { db } = world.handle;
    const { deviceId, registryId } = seedDevice();
    const first = seedAsset(world, { name: "Atelier intake" });
    const second = seedAsset(world, { name: "Lämmönvaihdin" });
    const input = { deviceId, name: "Monitor", category: "other" };
    unwrap(await importHaDevice({ ...input, existingAssetId: first, review: reviewFor(deviceId, first),
      linkDevice: false, entities: [{ registryId, role: "status" }] }));
    unwrap(await importHaDevice({ ...input, existingAssetId: second, review: reviewFor(deviceId, second) }));
    writeTx(db, tx => {
      tx.update(assetHaLink).set({ linkState: "renamed" }).where(eq(assetHaLink.assetId, first)).run();
      tx.update(haEntity).set({ name: "Puhallin", entityId: "sensor.fan" }).where(eq(haEntity.registryId, registryId)).run();
    });
    const find = (query: string, includeHidden = false) => browseRegistry(db, { query, includeHidden }).groups
      .flatMap(floor => floor.areas.flatMap(area => area.devices));
    const reviewKey = reviewFor(deviceId, first).deviceKey;
    const owners = [
      { id: first, name: "Atelier intake", wholeDevice: false },
      { id: second, name: "Lämmönvaihdin", wholeDevice: true },
    ];
    for (const query of ["intake ATELIER", "mac   lammonvaihdin"]) {
      expect(find(query)).toMatchObject([{ deviceId, owners, reviewKey, matchedReading: null }]);
    }
    expect(find("puhallin atelier")).toMatchObject([{ deviceId, reviewKey, matchedReading: "Puhallin · sensor.fan" }]);
    expect(find("lammonvaihdin sensor.fan")).toMatchObject([{ deviceId, reviewKey, matchedReading: "sensor.fan" }]);
    writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "retired" }).where(eq(assetHaLink.assetId, first)).run());
    expect(find("atelier")).toEqual([]);
    expect(find("lammonvaihdin")).toMatchObject([{ owners: [owners[1]] }]);
    writeTx(db, tx => tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, registryId)).run());
    expect(find("lammonvaihdin")).toEqual([]);
    expect(find("lammonvaihdin", true)).toMatchObject([{ deviceId }]);
  });

  it("creates equipment from a device, prefilled from the registry", async () => {
    const { deviceId, registryId } = seedDevice();
    const result = unwrap(
      await importHaDevice({
        deviceId,
        name: "Ilmanvaihtokone",
        category: "hvac",
        locationId: world.locationId,
        entities: [{ registryId, role: "status" }],
      }),
    );
    expect(result.created).toBe(true);
    expect(result.linkCount).toBe(2);
    const row = world.handle.db.select().from(asset).where(eq(asset.id, result.assetId)).get();
    expect(world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.haDeviceId, deviceId)).get()?.importedDeviceName).toBeNull();
    expect(row?.manufacturer).toBe("Parmair");
    expect(row?.modelName).toBe("MAC 120");
    // Never a fabricated install date: HA knows when it first saw the device, not when it went in.
    expect(row?.installedOn).toBeNull();
    expect(row?.installedOnPrecision).toBe("unknown");
  });

  it("marks a `service` device as software with no room", async () => {
    const { deviceId } = seedDevice({ entryType: "service" });
    const result = unwrap(
      await importHaDevice({
        deviceId,
        name: "Zigbee bridge",
        category: "software",
        locationId: world.locationId,
      }),
    );
    expect(result.isVirtual).toBe(true);
    const row = world.handle.db.select().from(asset).where(eq(asset.id, result.assetId)).get();
    expect(row?.isVirtual).toBe(true);
    expect(row?.locationId).toBeNull();
  });

  it("links a device to equipment that already exists", async () => {
    const assetId = seedAsset(world, { name: "Hand-entered unit" });
    const { deviceId, registryId } = seedDevice();
    const result = unwrap(
      await importHaDevice({
        deviceId,
        existingAssetId: assetId,
        name: "ignored",
        category: "hvac",
        entities: [{ registryId, role: "status" }],
      }),
    );
    expect(result.created).toBe(false);
    expect(result.assetId).toBe(assetId);
    expect(
      world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).all(),
    ).toHaveLength(2);
  });

  it("does not collide on the primary role when a second device is linked", async () => {
    const assetId = seedAsset(world);
    const first = seedDevice();
    const second = seedDevice();
    unwrap(
      await importHaDevice({
        deviceId: first.deviceId,
        existingAssetId: assetId,
        name: "x",
        category: "hvac",
      }),
    );
    unwrap(
      await importHaDevice({
        deviceId: second.deviceId,
        existingAssetId: assetId,
        name: "x",
        category: "hvac",
      }),
    );
    const primaries = world.handle.db
      .select()
      .from(assetHaLink)
      .where(and(eq(assetHaLink.assetId, assetId), eq(assetHaLink.role, "primary")))
      .all();
    expect(primaries).toHaveLength(1);
  });

  function bulkChoice(deviceId: string, query = "") {
    const row = browseRegistry(world.handle.db, { query, includeHidden: true, hideDead: false }).groups
      .flatMap(floor => floor.areas.flatMap(area => area.devices)).find(device => device.deviceId === deviceId)!;
    return { deviceId, deviceKey: row.reviewKey, mappedLocationId: row.entryType !== "service" &&
      row.suggestedLocationSource === "confirmed" ? row.suggestedLocationId : null };
  }

  function batch(...ids: string[]) {
    return { accountId: world.user.id, idempotencyKey: newId(), category: "other",
      devices: ids.map(id => bulkChoice(id)) };
  }

  function pair(deviceId: string, assetId: string) {
    const targetKey = importTargets(world.handle.db, assetId)[0]!.reviewKey;
    return { ...bulkChoice(deviceId), guided: "pair", target: { assetId, targetKey }, entities: [] };
  }

  it("pairs repeated hardware and event controls with the chosen equipment, preserving details and replaying once", async () => {
    const { db, assetId, areaId, deviceId, current } = possibleUnit();
    const twin = seedDevice({ areaId });
    const control = seedDevice();
    const second = seedAsset(world, { name: "Other unit", status: "planned" });
    const remote = seedAsset(world, { name: "Bedside remote", locationId: null });
    writeTx(db, tx => {
      tx.update(haEntity).set({ domain: "event", entityId: "event.bedside_press", platform: "zha" })
        .where(eq(haEntity.registryId, control.registryId)).run();
    });
    expect(current().possible).toBeUndefined();
    const devices = browseRegistry(db, { query: "", includeHidden: false }).groups
      .flatMap(floor => floor.areas.flatMap(area => area.devices));
    expect(devices.every(row => row.canPair)).toBe(true);
    expect(devices.find(row => row.deviceId === control.deviceId)?.adoption).toBeUndefined();
    expect(importTargets(db).filter(row => row.canPair)).toHaveLength(3);
    const input = {
      ...batch(), devices: [pair(twin.deviceId, assetId), pair(deviceId, second), pair(control.deviceId, remote)],
    };
    const before = db.select().from(asset).all();
    const result = unwrap(await importHaDevices(input));
    expect(result).toEqual({ createdCount: 0, linkedCount: 3, skipped: [] });
    expect(db.select().from(asset).all()).toEqual(before);
    expect(current().canPair).toBe(false);
    expect(importTargets(db).filter(row => row.canPair)).toEqual([]);
    const links = db.select().from(assetHaLink).all();
    expect(links).toHaveLength(3);
    for (const row of input.devices) expect(links).toContainEqual(expect.objectContaining({
      assetId: row.target.assetId, haDeviceId: row.deviceId, linkKind: "device", role: "primary",
      importedDeviceName: null, linkState: "active",
    }));
    const review = unwrap(await reviewImportedEquipment({
      accountId: world.user.id, requestIds: [input.idempotencyKey], expectedCount: 3,
    }));
    expect(review.rows.map(row => [row.id, row.deviceId])).toEqual(input.devices.map(row => [row.target.assetId, row.deviceId]));
    // A lost response must never recreate a removed link or accept a changed pairing.
    writeTx(db, tx => tx.delete(assetHaLink).where(eq(assetHaLink.assetId, second)).run());
    const audit = db.select().from(auditLog).all();
    mocks.userId.current = seedUser(world.handle, { username: "other", name: "Other" }).id;
    expect(expectRefusal(await importHaDevices(input))).toBe("ha_link_account_changed");
    mocks.userId.current = null;
    expect(expectRefusal(await importHaDevices(input))).toBe("unauthorized");
    mocks.userId.current = world.user.id;
    expect(unwrap(await importHaDevices(input))).toEqual(result);
    expect(expectRefusal(await importHaDevices({ ...input, devices: input.devices.slice(1) }))).toBe("ha_import_request_conflict");
    expect(db.select().from(assetHaLink).all()).toHaveLength(2);
    expect(db.select().from(auditLog).all()).toEqual(audit);
    expect(db.select().from(idempotencyKey).all()).toHaveLength(1);
  });

  it("rejects mixed batches, duplicate devices or targets and unreviewed changes without creating equipment", async () => {
    const { db, deviceId, registryId, assetId, current } = possibleUnit();
    const other = seedDevice();
    const alternate = seedAsset(world, { name: "My chosen unit" });
    const first = pair(other.deviceId, assetId);
    const last = pair(deviceId, alternate);
    expect(current().possible?.id).toBe(assetId);
    const input = { ...batch(), devices: [first, last] };
    const refuse = async (changed: unknown) =>
      expectRefusal(await importHaDevices({ ...input, devices: [first, changed] }));
    for (const changed of [
      bulkChoice(deviceId), { ...last, guided: "match" }, { ...last, matchChoice: "separate" },
      { ...last, guided: undefined }, { ...last, target: undefined },
      { ...last, entities: [{ registryId, role: "status" }] }, { ...last, deviceId: first.deviceId },
      { ...last, target: first.target }, { ...last, target: { assetId: alternate } },
    ]) expect(await refuse(changed)).toBe("invalid_request");
    for (const changed of [
      { ...last, deviceKey: "0".repeat(64) }, { ...last, mappedLocationId: null },
      { ...last, target: { ...last.target, targetKey: "0".repeat(64) } },
    ]) expect(await refuse(changed)).toBe("ha_import_changed");
    writeTx(db, tx => tx.update(asset).set({ name: "New local name" }).where(eq(asset.id, alternate)).run());
    expect(await refuse(last)).toBe("ha_import_changed");
    expect(db.select().from(assetHaLink).all()).toEqual([]);
    expect(db.select().from(asset).all()).toHaveLength(2);
    expect(db.select().from(idempotencyKey).all()).toEqual([]);
    expect(db.select().from(auditLog).all()).toEqual([]);
    // An explicit choice can differ from the product hint without overwriting either record.
    expect(unwrap(await importHaDevices({ ...input, devices: [pair(deviceId, alternate)] }))).toEqual({
      createdCount: 0, linkedCount: 1, skipped: [],
    });
    expect(db.select().from(assetHaLink).get()?.assetId).toBe(alternate);
  });

  it("rechecks a confirmed room even when a mapping change leaves both review keys intact", async () => {
    const { db, deviceId, assetId } = possibleUnit();
    writeTx(db, tx => tx.update(asset).set({ modelName: null }).run());
    const original = pair(deviceId, assetId);
    writeTx(db, tx => tx.update(locationMapping).set({ source: "suggested" }).run());
    expect(pair(deviceId, assetId)).toEqual({ ...original, mappedLocationId: null });
    expect(expectRefusal(await importHaDevices({ ...batch(), devices: [original] }))).toBe("ha_import_changed");
    expect(db.select().from(assetHaLink).all()).toEqual([]);
  });

  it("keeps all previous target links and missing device owners out of manual pairing", async () => {
    const { db } = world.handle;
    const targetId = seedAsset(world);
    const alternative = seedAsset(world);
    const source = seedDevice();
    const unowned = seedDevice();
    const target = pair(unowned.deviceId, targetId);
    const device = pair(source.deviceId, alternative);
    const input = batch();
    const refused = async (row: typeof target) =>
      expect(expectRefusal(await importHaDevices({ ...input, devices: [row] }))).toBe("ha_import_changed");
    writeTx(db, tx => tx.insert(assetHaLink).values({
      id: newId(), assetId: targetId, linkKind: "entity", haEntityRegistryId: source.registryId,
      role: "status", linkState: "active", createdAtMs: 1, updatedAtMs: 1,
    }).run());
    await refused(device);
    writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "missing" }).run());
    const row = browseRegistry(db, { query: "", includeHidden: false }).groups
      .flatMap(floor => floor.areas.flatMap(area => area.devices)).find(row => row.deviceId === source.deviceId)!;
    expect(row.canPair).toBe(false);
    expect(row.reviewKey).toBe(device.deviceKey);
    await refused(device);
    for (const linkState of ["missing", "retired", "replaced", "renamed", "active"] as const) {
      writeTx(db, tx => tx.update(assetHaLink).set({ linkState }).run());
      const current = importTargets(db, targetId)[0]!;
      expect(current.canPair).toBeFalsy();
      expect(current.reviewKey).toBe(target.target.targetKey);
      await refused(target);
    }
    expect(db.select().from(assetHaLink).all()).toHaveLength(1);
    expect(db.select().from(idempotencyKey).all()).toEqual([]);
  });

  it("requires a physical target and visible, non-ignored hardware even with visibility filters open", async () => {
    const { db } = world.handle;
    const id = seedAsset(world);
    const { deviceId, registryId } = seedDevice();
    const input = { ...batch(), devices: [pair(deviceId, id)] };
    const row = () => browseRegistry(db, { query: "", includeHidden: true, hideDead: false, includeIgnored: true }).groups
      .flatMap(floor => floor.areas.flatMap(area => area.devices)).find(row => row.deviceId === deviceId);
    for (const patch of [{ category: "software" as const }, { isVirtual: true, category: "other" as const }]) {
      writeTx(db, tx => tx.update(asset).set(patch).run());
      expect(importTargets(db, id)[0]?.canPair).toBeFalsy();
      expect(expectRefusal(await importHaDevices(input))).toBe("ha_import_changed");
    }
    writeTx(db, tx => tx.update(asset).set({ category: "hvac", isVirtual: false }).run());
    for (const patch of [{ entryType: "service" }, { entryType: null, disabledBy: "user" }]) {
      writeTx(db, tx => tx.update(haDevice).set(patch).run());
      expect(row()?.canPair).toBe(false);
      expect(expectRefusal(await importHaDevices({ ...input, devices: [pair(deviceId, id)] }))).toBe("ha_import_changed");
    }
    writeTx(db, tx => tx.update(haDevice).set({ disabledBy: null }).run());
    for (const patch of [{ hiddenBy: "user" }, { disabledBy: "user" }, { platform: "template" }, { platform: "mobile_app" }]) {
      writeTx(db, tx => tx.update(haEntity).set({ hiddenBy: null, disabledBy: null, ...patch }).run());
      expect(row()?.canPair).toBe(false);
      expect(expectRefusal(await importHaDevices({ ...input, devices: [pair(deviceId, id)] }))).toBe("ha_import_changed");
    }
    writeTx(db, tx => tx.update(haEntity).set({ platform: "unifi" }).run());
    expect(row()).toBeUndefined();
    expect(expectRefusal(await importHaDevices(input))).toBe("ha_import_changed");
    writeTx(db, tx => tx.update(haEntity).set({ platform: "modbus" }).run());
    for (const item of [{ kind: "entity", registryId }, { kind: "device", registryId: deviceId }] as const) {
      writeTx(db, tx => changeHaReview(tx, world.user.id, [item], true));
      expect(row()?.canPair).toBe(false);
      expect(expectRefusal(await importHaDevices(input))).toBe("ha_import_changed");
      writeTx(db, tx => changeHaReview(tx, world.user.id, [item], false));
    }
    expect(db.select().from(assetHaLink).all()).toEqual([]);
    expect(db.select().from(idempotencyKey).all()).toEqual([]);
  });

  it("hides new UniFi-only devices by registry identity even with import filters open", () => {
    const db = world.handle.db;
    const tracker = seedDevice(), accessPoint = seedDevice(), protect = seedDevice();
    const mixed = seedDevice(), other = seedDevice(), identifierOnly = seedDevice();
    const target = { kind: "device", registryId: tracker.deviceId } as const;
    writeTx(db, tx => {
      tx.update(haEntity).set({ platform: "unifi", domain: "device_tracker", entityId: "device_tracker.network_client" })
        .where(eq(haEntity.registryId, tracker.registryId)).run();
      tx.update(haEntity).set({ platform: "unifi", domain: "switch", entityId: "switch.fixture_access_point" })
        .where(eq(haEntity.registryId, accessPoint.registryId)).run();
      tx.update(haEntity).set({ platform: "unifi_protect" }).where(eq(haEntity.registryId, protect.registryId)).run();
      tx.update(haEntity).set({ platform: "unifi" }).where(eq(haEntity.registryId, mixed.registryId)).run();
      tx.insert(haEntity).values({ deviceId: mixed.deviceId, registryId: newId(), entityId: "sensor.fixture_matter",
        platform: "matter", domain: "sensor", hiddenBy: "user", firstSeenMs: 1, lastSeenMs: 1 }).run();
      tx.update(haDevice).set({ identifiersJson: '[["unifi", "fixture-network-device"]]' })
        .where(eq(haDevice.deviceId, identifierOnly.deviceId)).run();
      tx.update(haEntity).set({ removedAtMs: 2 }).where(eq(haEntity.registryId, identifierOnly.registryId)).run();
      tx.update(haEntity).set({ platform: "mobile_app", domain: "device_tracker", entityId: "device_tracker.fixture_phone" })
        .where(eq(haEntity.registryId, other.registryId)).run();
      tx.update(haDevice).set({ manufacturer: "UniFi" }).where(eq(haDevice.deviceId, other.deviceId)).run();
      changeHaReview(tx, world.user.id, [target], true);
    });
    const filters = { includeHidden: true, hideDead: false, includeIgnored: true };
    const search = (query: string) => browseRegistry(db, { ...filters, query });
    expect(search("")).toMatchObject({ deviceCount: 3, hiddenDeviceCount: 0, deadDeviceCount: 0, cacheEmpty: false });
    expect(search("").groups.flatMap(floor => floor.areas.flatMap(area => area.devices.map(row => row.deviceId))))
      .toEqual(expect.arrayContaining([protect.deviceId, mixed.deviceId, other.deviceId]));
    expect(browseRegistry(db, { query: "", includeHidden: false }).deviceCount).toBe(3);
    expect(search("device_tracker.network_client").deviceCount).toBe(0);
    expect(search("switch.fixture_access_point").deviceCount).toBe(0);
    expect(ignoredHaItems(db)).toEqual([expect.objectContaining(target)]);
    writeTx(db, tx => changeHaReview(tx, world.user.id, [target], false));
    expect(ignoredHaItems(db)).toEqual([]);
    expect(search("device_tracker.network_client").deviceCount).toBe(0);
    expect(listLinkableEntities(db, { query: "device_tracker.network_client" }).entities)
      .toEqual([expect.objectContaining({ registryId: tracker.registryId })]);
  });

  it("skips stale UniFi selections in single and bulk imports and keeps existing links available", async () => {
    const db = world.handle.db;
    const stale = seedDevice(), linked = seedDevice(), ordinary = seedDevice();
    const input = batch(stale.deviceId, ordinary.deviceId);
    const linkedAsset = unwrap(await importHaDevice({ deviceId: linked.deviceId, name: "Fixture equipment", category: "other",
      linkDevice: false, entities: [{ registryId: linked.registryId, role: "status" }] }));
    writeTx(db, tx => {
      tx.update(haEntity).set({ platform: "unifi" }).where(eq(haEntity.registryId, stale.registryId)).run();
      tx.update(haEntity).set({ platform: "unifi" }).where(eq(haEntity.registryId, linked.registryId)).run();
    });
    expect(expectRefusal(await importHaDevice({ deviceId: stale.deviceId, name: "Fixture network device", category: "other" })))
      .toBe("ha_import_unifi");
    const outcome = { createdCount: 1, skipped: [{ deviceId: stale.deviceId, reason: "ha_import_unifi" }] };
    expect(unwrap(await importHaDevices(input))).toEqual(outcome);
    expect(unwrap(await importHaDevices(input))).toEqual(outcome);
    expect(browseRegistry(db, { query: "", includeHidden: true, hideDead: false }).deviceCount).toBe(1);
    expect(importOwners(db, [linked.deviceId]).get(linked.deviceId))
      .toEqual([expect.objectContaining({ id: linkedAsset.assetId, wholeDevice: false })]);
    expect(db.select().from(asset).all()).toHaveLength(2);
  });

  function possibleUnit() {
    const db = world.handle.db;
    const areaId = "test-area";
    const assetId = seedAsset(world, { name: "My unit" });
    writeTx(db, tx => {
      tx.update(location).set({ kind: "room" }).where(eq(location.id, world.locationId)).run();
      tx.update(asset).set({ manufacturer: "PARMAIR", modelName: "mac 120" }).where(eq(asset.id, assetId)).run();
      tx.insert(haArea).values({ areaId, name: "Bench", lastSeenMs: 1 }).run();
      tx.insert(locationMapping).values({ id: "unit-room", haKind: "area", haId: areaId, locationId: world.locationId,
        source: "confirmed", createdAtMs: 1, updatedAtMs: 1 }).run();
    });
    const { deviceId, registryId } = seedDevice({ areaId });
    const current = (query = "", includeIgnored = false) => browseRegistry(db, { query, includeHidden: true, hideDead: false, includeIgnored }).groups
      .flatMap(floor => floor.areas.flatMap(area => area.devices)).find(device => device.deviceId === deviceId)!;
    return { db, assetId, areaId, deviceId, registryId, current };
  }

  function guidedUnit() {
    const unit = possibleUnit();
    writeTx(unit.db, tx => {
      tx.update(haEntity).set({ domain: "fan", entityId: "fan.unit", liveState: "on", liveAtMs: 42 }).run();
      tx.update(haDevice).set({ firstSeenMs: 10, nameByUser: "Bench fan" }).run();
    });
    const choose = (guided: "ready" | "match", matchChoice?: "existing" | "separate") => ({
      ...batch(unit.deviceId), devices: [{ ...bulkChoice(unit.deviceId), guided, matchChoice }],
    });
    const changed = { createdCount: 0, skipped: [{ deviceId: unit.deviceId, reason: "ha_import_changed" }] };
    return { ...unit, choose, changed };
  }

  function unplacedFans() {
    const first = guidedUnit();
    const { db } = first;
    const second = seedDevice();
    writeTx(db, tx => {
      tx.update(locationMapping).set({ source: "suggested" }).run();
      tx.update(asset).set({ modelName: null }).run();
      tx.update(haDevice).set({ nameByUser: "Ceiling fan" }).where(eq(haDevice.deviceId, second.deviceId)).run();
      tx.update(haEntity).set({ domain: "fan", entityId: "fan.ceiling", liveState: "off", liveAtMs: 42 })
        .where(eq(haEntity.registryId, second.registryId)).run();
    });
    const placement = adoptionRooms(db)[0]!;
    const devices = [first, second].map(({ deviceId }) => ({
      ...bulkChoice(deviceId), guided: "place", placement, category: "hvac",
    }));
    const preview = { accountId: world.user.id, placement, devices };
    const input = { ...batch(), devices };
    return { db, first, second, placement, input, preview };
  }

  it("rechecks possible equipment and invalidates earlier imports and pair choices after matching an area", async () => {
    const { db, assetId, deviceId, areaId, current, changed } = guidedUnit();
    writeTx(db, tx => tx.update(locationMapping).set({ source: "suggested" }).run());
    expect(current().adoption).toBe("place");
    const importDraft = batch(deviceId);
    const pairDraft = { ...batch(), devices: [pair(deviceId, assetId)] };
    const registry = db.select().from(haDevice).all();
    unwrap(await confirmAreaRooms({ accountId: world.user.id, matches: [areaRoomChoice(areaId)] }));
    expect(current()).toMatchObject({ adoption: "match", possible: { id: assetId },
      suggestedLocationSource: "confirmed", suggestedLocationId: world.locationId });
    expect(unwrap(await importHaDevices(importDraft))).toEqual(changed);
    expect(expectRefusal(await importHaDevices(pairDraft))).toBe("ha_import_changed");
    expect(db.select().from(haDevice).all()).toEqual(registry);
    expect(db.select().from(asset).all()).toHaveLength(1);
    expect(db.select().from(assetHaLink).all()).toEqual([]);
  });

  it("files selected devices with no area or only a suggestion in one local room and replays the original receipt", async () => {
    const { db, first, second, preview, placement, input } = unplacedFans();
    expect(placement).toMatchObject({ value: world.locationId, label: "Autotalli", hint: "Example House" });
    const mapping = db.select().from(locationMapping).all();
    const registry = db.select().from(haDevice).all();
    expect(unwrap(await previewAdoptionRoom(preview))).toEqual({ blocked: [] });
    expect(db.select().from(asset).all()).toHaveLength(1);
    expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
    const manual = seedDevice({ entryType: "service" });
    const request = { ...input, devices: [
      { ...input.devices[0]!, category: "electrical", entities: [{ registryId: first.registryId, role: "status" }] },
      input.devices[1]!, bulkChoice(manual.deviceId),
    ] };
    const saved = unwrap(await importHaDevices(request));
    expect(saved).toEqual({ createdCount: 3, skipped: [] });
    expect(db.select().from(asset).all()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Bench fan", category: "electrical", locationId: world.locationId }),
      expect.objectContaining({ name: "Ceiling fan", category: "hvac", locationId: world.locationId }),
      expect.objectContaining({ isVirtual: true, locationId: null }),
    ]));
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.linkKind, "entity")).all())
      .toMatchObject([{ haEntityRegistryId: first.registryId, role: "status" }]);
    expect(db.select().from(locationMapping).all()).toEqual(mapping);
    expect(db.select().from(haDevice).all()).toEqual(expect.arrayContaining(registry));
    expect(db.select().from(haDevice).where(eq(haDevice.deviceId, second.deviceId)).get()?.areaId).toBeNull();
    writeTx(db, tx => tx.update(location).set({ name: "New room name" }).where(eq(location.id, world.locationId)).run());
    expect(unwrap(await importHaDevices(request))).toEqual(saved);
    const fresh = adoptionRooms(db)[0]!;
    expect(expectRefusal(await importHaDevices({ ...request, devices: request.devices.map(row =>
      "placement" in row ? { ...row, placement: fresh } : row) }))).toBe("ha_import_request_conflict");
  });

  it("uses only one reviewed room for place rows and keeps account checks on the preview", async () => {
    const { input, placement, preview } = unplacedFans();
    const first = input.devices[0]!, second = input.devices[1]!;
    for (const patch of [
      { guided: undefined }, { guided: "ready" }, { placement: undefined }, { mappedLocationId: placement.value },
      { matchChoice: "separate" }, { placement: { ...placement, value: newId() } },
      { placement: { ...placement, reviewKey: "0".repeat(64) } },
    ]) {
      expect(expectRefusal(await importHaDevices({ ...input, devices: [first, { ...second, ...patch }] }))).toBe("invalid_request");
    }
    expect(expectRefusal(await previewAdoptionRoom({ ...preview, devices: [first, first] }))).toBe("invalid_request");
    expect(expectRefusal(await previewAdoptionRoom({ ...preview, accountId: newId() }))).toBe("ha_link_account_changed");
  });

  it("rejects a stale, renamed or ambiguous room and offers a fresh choice on save", async () => {
    const { db, preview, input } = unplacedFans();
    writeTx(db, tx => tx.update(location).set({ name: "Renamed" }).where(eq(location.id, world.propertyId)).run());
    expect(expectRefusal(await previewAdoptionRoom(preview))).toBe("ha_import_changed");
    expect(unwrap(await importHaDevices(input))).toEqual({ createdCount: 0,
      skipped: input.devices.map(({ deviceId }) => ({ deviceId, reason: "ha_import_room_conflict" })) });
    writeTx(db, tx => tx.insert(location).values({ id: newId(), kind: "room", parentId: world.propertyId,
      name: " AUTOTALLI ", slug: "ambiguous", createdAtMs: 1, updatedAtMs: 1 }).run());
    expect(adoptionRooms(db)).toEqual([]);
    writeTx(db, tx => tx.update(location).set({ needsReconciliation: true }).where(eq(location.slug, "ambiguous")).run());
    expect(adoptionRooms(db)).toHaveLength(1);
    writeTx(db, tx => tx.update(location).set({ needsReconciliation: true }).where(eq(location.id, world.propertyId)).run());
    expect(adoptionRooms(db)).toEqual([]);
  });

  it("catches duplicate names and product conflicts in the chosen room without inventing match choices", async () => {
    const { db, preview, input, first } = unplacedFans();
    writeTx(db, tx => tx.update(asset).set({ modelName: "mac 120" }).run());
    expect(unwrap(await previewAdoptionRoom(preview)).blocked).toEqual(
      input.devices.map(({ deviceId }) => ({ deviceId, reason: "check" })));
    writeTx(db, tx => tx.update(asset).set({ modelName: null }).run());
    expect(unwrap(await previewAdoptionRoom(preview))).toEqual({ blocked: [] });
    writeTx(db, tx => tx.update(asset).set({ name: "BÉNCH  FAN" }).run());
    expect(unwrap(await previewAdoptionRoom(preview)).blocked).toEqual([{ deviceId: first.deviceId, reason: "check" }]);
    expect(unwrap(await importHaDevices(input))).toEqual({ createdCount: 1,
      skipped: [{ deviceId: first.deviceId, reason: "ha_import_room_conflict" }] });
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.assetId, first.assetId)).all()).toHaveLength(0);
  });

  it("rechecks current sibling links in the destination and treats a new missing link as a room conflict", async () => {
    const { db, preview, input, first } = unplacedFans();
    const sibling = seedDevice({ areaId: first.areaId });
    writeTx(db, tx => {
      tx.update(haDevice).set({ areaId: null }).where(eq(haDevice.deviceId, first.deviceId)).run();
      tx.update(locationMapping).set({ source: "confirmed" }).run();
      tx.update(asset).set({ modelName: "mac 120" }).run();
      tx.update(haEntity).set({ domain: "fan", entityId: "fan.wall", liveAtMs: 42, liveState: "on" })
        .where(eq(haEntity.registryId, sibling.registryId)).run();
    });
    unwrap(await importHaDevice({ deviceId: sibling.deviceId, existingAssetId: first.assetId, category: "hvac", name: "Wall" }));
    const devices = [input.devices[1]!];
    expect(unwrap(await previewAdoptionRoom({ ...preview, devices }))).toEqual({ blocked: [] });
    writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "missing" }).run());
    expect(unwrap(await importHaDevices({ ...input, devices }))).toEqual({ createdCount: 0,
      skipped: [{ deviceId: devices[0]!.deviceId, reason: "ha_import_room_conflict" }] });
  });

  it("refuses a new confirmed mapping or lost device liveness even when the room choice still exists", async () => {
    const { db, preview, input, second } = unplacedFans();
    expect(unwrap(await previewAdoptionRoom(preview))).toEqual({ blocked: [] });
    writeTx(db, tx => {
      tx.update(locationMapping).set({ source: "confirmed" }).run();
      tx.update(haEntity).set({ liveRestored: true }).where(eq(haEntity.registryId, second.registryId)).run();
    });
    expect(unwrap(await previewAdoptionRoom(preview)).blocked).toEqual(
      input.devices.map(({ deviceId }) => ({ deviceId, reason: "changed" })));
    expect(unwrap(await importHaDevices(input))).toEqual({ createdCount: 0,
      skipped: input.devices.map(({ deviceId }) => ({ deviceId, reason: "ha_import_changed" })) });
  });

  it("never uses a proposed room on an intervening owner to clear another device's model conflict", async () => {
    const { db, preview, first, second } = unplacedFans();
    writeTx(db, tx => tx.update(asset).set({ modelName: "mac 120" }).run());
    unwrap(await importHaDevice({ deviceId: first.deviceId, existingAssetId: first.assetId, category: "hvac", name: "Bench" }));
    expect(unwrap(await previewAdoptionRoom(preview)).blocked).toEqual([
      { deviceId: first.deviceId, reason: "changed" }, { deviceId: second.deviceId, reason: "check" },
    ]);
  });

  it("only guides a real device with measured primary hardware and a current confirmed room", () => {
    const { db, current, registryId, deviceId } = guidedUnit();
    expect(current()).toMatchObject({ firstSeenMs: 10, adoption: "match" });
    writeTx(db, tx => tx.update(locationMapping).set({ source: "suggested" }).run());
    expect(current().adoption).toBe("place");
    writeTx(db, tx => {
      tx.update(locationMapping).set({ source: "confirmed" }).run();
      tx.update(location).set({ needsReconciliation: true }).where(eq(location.id, world.locationId)).run();
    });
    expect(current().adoption).toBe("place");
    writeTx(db, tx => {
      tx.update(location).set({ needsReconciliation: false }).where(eq(location.id, world.locationId)).run();
      tx.update(haArea).set({ removedAtMs: 50 }).run();
    });
    expect(current().adoption).toBe("place");
    writeTx(db, tx => tx.update(haArea).set({ removedAtMs: null }).run());
    for (const target of [{ kind: "entity" as const, registryId }, { kind: "device" as const, registryId: deviceId }]) {
      writeTx(db, tx => changeHaReview(tx, world.user.id, [target], true));
      expect(current("", true).adoption).toBeUndefined();
      writeTx(db, tx => changeHaReview(tx, world.user.id, [target], false));
      expect(current().adoption).toBe("match");
    }
    writeTx(db, tx => tx.update(haDevice).set({ entryType: "service" }).run());
    expect(current().adoption).toBeUndefined();
    writeTx(db, tx => tx.update(haDevice).set({ entryType: null, disabledBy: "user" }).run());
    expect(current().adoption).toBeUndefined();
    writeTx(db, tx => tx.update(haDevice).set({ disabledBy: null, name: null, nameByUser: null }).run());
    expect(current().adoption).toBeUndefined();
  });

  it("requires a fresh explicit decision on a guided match, with no automatic reading links", async () => {
    const { db, choose, changed, current, assetId } = guidedUnit();
    expect(unwrap(await importHaDevices(choose("match")))).toEqual(changed);
    expect(unwrap(await importHaDevices(choose("ready", "existing")))).toEqual(changed);
    const stale = choose("match", "existing");
    writeTx(db, tx => tx.update(asset).set({ name: "Revised unit" }).run());
    expect(unwrap(await importHaDevices(stale))).toEqual(changed);
    const retry = choose("match", "existing");
    const result = unwrap(await importHaDevices(retry));
    expect(result).toEqual({ createdCount: 0, linkedCount: 1, skipped: [] });
    expect(current().adoption).toBeUndefined();
    expect(db.select().from(assetHaLink).all()).toMatchObject([{ assetId, linkKind: "device", role: "primary" }]);
    writeTx(db, tx => tx.update(haEntity).set({ liveState: "unavailable" }).run());
    expect(unwrap(await importHaDevices(retry))).toEqual(result);
  });

  it("keeps uncertain same-room units out of quick creation even with an ignored twin outside search", async () => {
    const { db, choose, changed, current, areaId, assetId } = guidedUnit();
    const twin = seedDevice({ areaId });
    writeTx(db, tx => {
      tx.update(haDevice).set({ nameByUser: "Wall fan" }).where(eq(haDevice.deviceId, twin.deviceId)).run();
      tx.update(haEntity).set({ domain: "fan", entityId: "fan.wall", liveState: "off", liveAtMs: 42 })
        .where(eq(haEntity.registryId, twin.registryId)).run();
      changeHaReview(tx, world.user.id, [{ kind: "device", registryId: twin.deviceId }], true);
    });
    expect(current("Bench fan").possible).toBeUndefined();
    expect(current("Bench fan").adoption).toBe("check");
    expect(unwrap(await importHaDevices(choose("ready")))).toEqual(changed);
    writeTx(db, tx => changeHaReview(tx, world.user.id, [{ kind: "device", registryId: twin.deviceId }], false));
    unwrap(await importHaDevice({ deviceId: twin.deviceId, existingAssetId: assetId, category: "other", name: "Wall fan" }));
    expect(current().adoption).toBe("ready");
    const input = choose("ready");
    writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "missing" }).run());
    expect(current().adoption).toBe("check");
    expect(unwrap(await importHaDevices(input))).toEqual(changed);
    writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "active" }).run());
    expect(unwrap(await importHaDevices(choose("ready")))).toEqual({ createdCount: 1, skipped: [] });
  });

  it("rechecks liveness, names, mapping and new collisions without binding changing values or blocking manual review", async () => {
    const { db, current, choose, deviceId, changed } = guidedUnit();
    writeTx(db, tx => tx.update(asset).set({ modelName: null }).run());
    expect(current().adoption).toBe("ready");
    const original = choose("ready");
    const retry = () => importHaDevices({ ...original, idempotencyKey: newId() });
    writeTx(db, tx => tx.update(haEntity).set({ liveRestored: true }).run());
    expect(current().adoption).toBeUndefined();
    expect(unwrap(await retry())).toEqual(changed);
    writeTx(db, tx => tx.update(haEntity).set({ liveRestored: false, liveState: "unavailable" }).run());
    expect(unwrap(await retry())).toEqual(changed);
    writeTx(db, tx => {
      tx.update(haEntity).set({ liveState: "off", liveAtMs: 55 }).run();
      tx.update(locationMapping).set({ source: "suggested" }).run();
    });
    expect(unwrap(await retry())).toEqual(changed);
    writeTx(db, tx => {
      tx.update(locationMapping).set({ source: "confirmed" }).run();
      tx.update(haDevice).set({ nameByUser: "New name" }).run();
    });
    expect(unwrap(await retry())).toEqual(changed);
    writeTx(db, tx => {
      tx.update(haDevice).set({ nameByUser: "Bench fan" }).run();
      tx.update(asset).set({ name: "BÉNCH  FAN" }).run();
    });
    expect(current().reviewKey).toBe(original.devices[0]!.deviceKey);
    expect(current().adoption).toBe("check");
    expect(unwrap(await retry())).toEqual(changed);
    expect(unwrap(await importHaDevices(batch(deviceId)))).toEqual({ createdCount: 1, skipped: [] });
  });

  it("rechecks the room used to rank equipment before applying an existing link", async () => {
    const { db, assetId, deviceId } = possibleUnit();
    writeTx(db, tx => tx.update(asset).set({ modelName: null }).run());
    const review = { ...reviewFor(deviceId, assetId), source: "confirmed" as const, locationId: world.locationId };
    const input = { deviceId, name: "Monitor", category: "other", existingAssetId: assetId, review };
    writeTx(db, tx => tx.update(locationMapping).set({ source: "suggested" }).run());
    expect(reviewFor(deviceId, assetId).deviceKey).toBe(review.deviceKey);
    expect(expectRefusal(await importHaDevice(input))).toBe("ha_import_changed");
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).all()).toHaveLength(0);
    unwrap(await importHaDevice({ ...input, review: { ...review, source: "suggested" } }));
  });

  it("only hints at unique, real product matches in a confirmed room, even when filters hide a twin", () => {
    const { db, areaId, assetId, current } = possibleUnit();
    expect(current().possible).toMatchObject({ id: assetId, name: "My unit", roomId: world.locationId });
    expect(current("my unit").reviewKey).toBe(current().reviewKey);
    expect(browseRegistry(db, { query: "my unit", includeHidden: true, hideDead: false, destinationId: "another" }).deviceCount).toBe(0);
    writeTx(db, tx => tx.update(locationMapping).set({ source: "suggested" }).run());
    expect(current().possible).toBeUndefined();
    expect(current("my unit")).toBeUndefined();
    writeTx(db, tx => {
      tx.update(locationMapping).set({ source: "confirmed" }).run();
      tx.update(asset).set({ modelName: "unknown" }).run();
      tx.update(haDevice).set({ model: "unknown" }).run();
    });
    expect(current().possible).toBeUndefined();
    writeTx(db, tx => {
      tx.update(asset).set({ modelName: "MAC 120" }).run();
      tx.update(haDevice).set({ model: "MAC 120", nameByUser: "Needle" }).run();
    });
    expect(current("Needle").possible?.id).toBe(assetId);
    seedDevice({ areaId });
    expect(current("Needle").possible).toBeUndefined();
  });

  it("rechecks the exact equipment choice, preserves saved details and replays the batch receipt", async () => {
    const { db, deviceId, registryId, assetId, current } = possibleUnit();
    const stale = current().reviewKey;
    const choose = () => ({ ...batch(deviceId), devices: [{ ...bulkChoice(deviceId), matchChoice: "existing",
      entities: [{ registryId, role: "status" }] }] });
    const changed = { createdCount: 0, skipped: [{ deviceId, reason: "ha_import_changed" }] };
    expect(unwrap(await importHaDevices(batch(deviceId)))).toEqual(changed);
    const input = choose();
    writeTx(db, tx => tx.update(asset).set({ name: "Handwritten name" }).run());
    expect(current().reviewKey).not.toBe(stale);
    expect(unwrap(await importHaDevices(input))).toEqual(changed);
    expect(db.select().from(assetHaLink).all()).toHaveLength(0);
    const retry = choose();
    const saved = unwrap(await importHaDevices(retry));
    expect(saved).toEqual({ createdCount: 0, linkedCount: 1, skipped: [] });
    expect(unwrap(await importHaDevices(retry))).toEqual(saved);
    const review = unwrap(await reviewImportedEquipment({
      accountId: world.user.id, requestIds: [retry.idempotencyKey], expectedCount: 1,
    }));
    expect(review.rows).toEqual([{ id: assetId, name: "Handwritten name", deviceId,
      locationPath: "Example House · Autotalli", houseSymbol: null }]);
    expect(db.select().from(asset).all()).toMatchObject([{ id: assetId, category: "hvac", name: "Handwritten name" }]);
    expect(db.select().from(assetHaLink).all()).toHaveLength(2);
    expect(current().possible).toBeUndefined();
  });

  it("reviews only confirmed equipment across chunks, including hidden results and later shared devices", async () => {
    const { db } = world.handle;
    const first = seedDevice(), skipped = seedDevice(), second = seedDevice();
    const one = batch(first.deviceId, skipped.deviceId), two = batch(second.deviceId);
    writeTx(db, tx => tx.update(haDevice).set({ removedAtMs: nowMs() }).where(eq(haDevice.deviceId, skipped.deviceId)).run());
    const result = unwrap(await importHaDevices(one));
    expect(result).toEqual({ createdCount: 1, skipped: [{ deviceId: skipped.deviceId, reason: "removed_in_ha" }] });
    expect(unwrap(await importHaDevices(one))).toEqual(result);
    unwrap(await importHaDevices(two));
    const original = importOwners(db);
    const a = original.get(first.deviceId)![0]!.id, b = original.get(second.deviceId)![0]!.id;
    const other = seedAsset(world, { name: "Another owner" });
    unwrap(await importHaDevice({ deviceId: first.deviceId, existingAssetId: other, name: "Another owner",
      category: "other", review: reviewFor(first.deviceId, other) }));
    const systemId = newId();
    writeTx(db, tx => {
      tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.deviceId, second.deviceId)).run();
      tx.update(asset).set({ name: "User label" }).where(eq(asset.id, a)).run();
      tx.update(assetHaLink).set({ linkState: "renamed" }).where(eq(assetHaLink.assetId, a)).run();
      tx.insert(system).values({ id: systemId, name: "Office", kind: "other",
        createdAtMs: nowMs(), updatedAtMs: nowMs(), createdBy: world.user.id, updatedBy: world.user.id }).run();
      tx.insert(systemAsset).values([{ systemId, assetId: other }, { systemId, assetId: a }]).run();
    });
    const input = { accountId: world.user.id, requestIds: [two.idempotencyKey, one.idempotencyKey], expectedCount: 2 };
    const before = db.select().from(auditLog).all();
    expect(unwrap(await reviewImportedEquipment(input))).toEqual({
      rows: [
        { id: b, deviceId: second.deviceId, name: "Parmair MAC 120", locationPath: null, houseSymbol: null },
        { id: a, deviceId: first.deviceId, name: "User label", locationPath: null, houseSymbol: null },
      ],
      systems: [{ id: systemId, name: "Office", kind: "other", memberCount: 2, memberAssetIds: [a] }],
    });
    expect(db.select().from(auditLog).all()).toEqual(before);
    for (const patch of [
      { requestIds: [one.idempotencyKey, one.idempotencyKey] },
      { requestIds: [one.idempotencyKey, newId()] },
      { expectedCount: 1 }, { expectedCount: 3 },
    ]) expect(expectRefusal(await reviewImportedEquipment({ ...input, ...patch }))).toBe("ha_import_unavailable");
    expect(expectRefusal(await reviewImportedEquipment({ ...input, expectedCount: 201 }))).toBe("invalid_request");
    const member = seedUser(world.handle, { username: "another-member", name: "Other Member" });
    mocks.userId.current = member.id;
    expect(expectRefusal(await reviewImportedEquipment(input))).toBe("ha_link_account_changed");
    expect(expectRefusal(await reviewImportedEquipment({ ...input, accountId: member.id }))).toBe("ha_import_unavailable");
    mocks.userId.current = null;
    expect(expectRefusal(await reviewImportedEquipment(input))).toBe("unauthorized");
  });

  it("rechecks the full approved import on both grouping writes and skips current members", async () => {
    const { db } = world.handle;
    const first = seedDevice(), second = seedDevice(), other = seedAsset(world);
    const request = batch(first.deviceId, second.deviceId);
    unwrap(await importHaDevices(request));
    const expectedImport = { accountId: world.user.id, requestIds: [request.idempotencyKey], expectedCount: 2 };
    const ids = unwrap(await reviewImportedEquipment(expectedImport)).rows.map(row => row.id);
    const create = (list: string[]) => upsertSystem({
      name: "Test import", kind: "other", expectedImport, members: list.map(assetId => ({ assetId })),
    });
    expect(expectRefusal(await create([ids[0]!]))).toBe("ha_import_unavailable");
    expect(expectRefusal(await create([ids[0]!, other]))).toBe("ha_import_unavailable");
    const { systemId } = unwrap(await upsertSystem({ name: "Existing", kind: "other", members: [{ assetId: ids[0] }] }));
    const add = (assetIds: string[]) => addSystemMembers({ systemId, assetIds, expectedImport, idempotencyKey: newId() });
    expect(expectRefusal(await add([other]))).toBe("ha_import_unavailable");
    const member = seedUser(world.handle, { username: "group-member", name: "Other Member" });
    mocks.userId.current = member.id;
    expect(expectRefusal(await add(ids))).toBe("ha_link_account_changed");
    expect(expectRefusal(await create(ids))).toBe("ha_link_account_changed");
    mocks.userId.current = world.user.id;
    writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "retired" }).where(eq(assetHaLink.assetId, ids[0]!)).run());
    expect(expectRefusal(await create(ids))).toBe("ha_import_unavailable");
    expect(expectRefusal(await add([ids[1]!]))).toBe("ha_import_unavailable");
    expect(db.select().from(system).all()).toHaveLength(1);
    expect(db.select().from(systemAsset).all()).toHaveLength(1);
    writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "active" }).where(eq(assetHaLink.assetId, ids[0]!)).run());
    expect(unwrap(await add([ids[1]!]))).toEqual({ systemId, addedCount: 1 });
    expect(unwrap(await create(ids)).systemId).not.toBe(systemId);
  });

  it("keeps earlier receipt counts replayable without guessing their units or using expired or damaged receipts", async () => {
    const { db } = world.handle;
    const request = batch(seedDevice().deviceId);
    const result = unwrap(await importHaDevices(request));
    const input = { accountId: world.user.id, requestIds: [request.idempotencyKey], expectedCount: 1 };
    const row = db.select().from(idempotencyKey).get()!;
    const receipt = JSON.parse(row.responseJson) as { payload: string; units: unknown[] };
    const legacy = JSON.stringify({ payload: receipt.payload, result });
    writeTx(db, tx => tx.update(idempotencyKey).set({ responseJson: legacy }).run());
    expect(unwrap(await importHaDevices(request))).toEqual(result);
    expect(expectRefusal(await reviewImportedEquipment(input))).toBe("ha_import_unavailable");
    for (const responseJson of ["{", JSON.stringify({ ...receipt, units: [] }),
      JSON.stringify({ ...receipt, result: { ...result, createdCount: 2 } })]) {
      writeTx(db, tx => tx.update(idempotencyKey).set({ responseJson }).run());
      expect(expectRefusal(await reviewImportedEquipment(input))).toBe("ha_import_unavailable");
    }
    writeTx(db, tx => tx.update(idempotencyKey)
      .set({ responseJson: row.responseJson, createdAtMs: nowMs() - 86_400_001 }).run());
    expect(expectRefusal(await reviewImportedEquipment(input))).toBe("ha_import_unavailable");
  });

  it("requires the same active association for every unit even if a link was repaired in place", async () => {
    const { db } = world.handle;
    const first = seedDevice(), second = seedDevice(), replacement = seedDevice();
    const request = batch(first.deviceId, second.deviceId);
    unwrap(await importHaDevices(request));
    const input = { accountId: world.user.id, requestIds: [request.idempotencyKey], expectedCount: 2 };
    const link = db.select().from(assetHaLink).where(eq(assetHaLink.haDeviceId, first.deviceId)).get()!;
    const refused = async () => expect(expectRefusal(await reviewImportedEquipment(input))).toBe("ha_import_unavailable");
    writeTx(db, tx => tx.update(assetHaLink).set({ haDeviceId: replacement.deviceId }).where(eq(assetHaLink.id, link.id)).run());
    await refused();
    writeTx(db, tx => tx.update(assetHaLink).set({ haDeviceId: first.deviceId, linkState: "retired" }).where(eq(assetHaLink.id, link.id)).run());
    await refused();
    writeTx(db, tx => {
      tx.update(assetHaLink).set({ linkState: "active" }).where(eq(assetHaLink.id, link.id)).run();
      tx.update(haDevice).set({ removedAtMs: nowMs() }).where(eq(haDevice.deviceId, first.deviceId)).run();
    });
    await refused();
    writeTx(db, tx => {
      tx.update(haDevice).set({ removedAtMs: null }).where(eq(haDevice.deviceId, first.deviceId)).run();
      tx.update(asset).set({ status: "lost" }).where(eq(asset.id, link.assetId)).run();
    });
    await refused();
    writeTx(db, tx => {
      tx.update(asset).set({ status: "installed" }).where(eq(asset.id, link.assetId)).run();
      tx.delete(assetHaLink).where(eq(assetHaLink.id, link.id)).run();
      tx.insert(assetHaLink).values({ ...link, id: newId() }).run();
    });
    await refused();
  });

  it("lets a reviewed device stay separate without changing the existing unit", async () => {
    const { db, deviceId, assetId } = possibleUnit();
    const result = unwrap(await importHaDevices({ ...batch(deviceId),
      devices: [{ ...bulkChoice(deviceId), matchChoice: "separate" }] }));
    expect(result).toEqual({ createdCount: 1, skipped: [] });
    expect(db.select().from(asset).all()).toHaveLength(2);
    expect(db.select().from(assetHaLink).all()[0]?.assetId).not.toBe(assetId);
  });

  it("bulk imports the entity roles explicitly selected for each device", async () => {
    const first = seedDevice();
    const second = seedDevice();
    const result = unwrap(
      await importHaDevices({
        accountId: world.user.id, idempotencyKey: newId(),
        devices: [
          {
            ...bulkChoice(first.deviceId),
            entities: [{ registryId: first.registryId, role: "status" }],
          },
          {
            ...bulkChoice(second.deviceId), category: "electrical",
            entities: [{ registryId: second.registryId, role: "power" }],
          },
        ],
        category: "hvac",
        useMappedLocation: true,
      }),
    );

    expect(result.createdCount).toBe(2);
    expect(result.skipped).toEqual([]);
    expect(world.handle.db.select().from(asset).all().map(row => row.category).sort()).toEqual(["electrical", "hvac"]);
    const entityLinks = world.handle.db
      .select()
      .from(assetHaLink)
      .where(eq(assetHaLink.linkKind, "entity"))
      .all();
    expect(entityLinks.map((link) => link.role).sort()).toEqual(["power", "status"]);
    expect(world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.linkKind, "device")).all()
      .map(link => link.importedDeviceName)).toEqual(["Parmair MAC 120", "Parmair MAC 120"]);
    expect(entityLinks.map((link) => link.haEntityRegistryId).sort()).toEqual(
      [first.registryId, second.registryId].sort(),
    );
  });

  it("refuses a bulk entity choice that belongs to another device and rolls back the batch", async () => {
    const first = seedDevice();
    const second = seedDevice();
    const assetsBefore = world.handle.db.select().from(asset).all().length;

    expect(
      expectRefusal(
        await importHaDevices({
          accountId: world.user.id, idempotencyKey: newId(),
          devices: [
            bulkChoice(second.deviceId),
            {
              ...bulkChoice(first.deviceId),
              entities: [{ registryId: second.registryId, role: "status" }],
            },
          ],
          category: "hvac",
          useMappedLocation: true,
        }),
      ),
    ).toBe("entity_device_mismatch");
    expect(world.handle.db.select().from(asset).all()).toHaveLength(assetsBefore);
    expect(world.handle.db.select().from(idempotencyKey).all()).toHaveLength(0);
  });

  it("rejects unknown categories and missing reviews before any device is imported", async () => {
    const first = seedDevice(), second = seedDevice();
    const input = batch(first.deviceId, second.deviceId);
    for (const patch of [{ category: "invalid" }, { deviceKey: undefined }, { mappedLocationId: undefined }]) {
      expect(expectRefusal(await importHaDevices({ ...input,
        devices: [input.devices[0], { ...input.devices[1], ...patch }],
      }))).toBe("invalid_request");
    }
    expect(expectRefusal(await importHaDevices({ ...input, accountId: undefined }))).toBe("invalid_request");
    expect(expectRefusal(await importHaDevices({ ...input, idempotencyKey: undefined }))).toBe("invalid_request");
    expect(world.handle.db.select().from(asset).all()).toHaveLength(0);
  });

  it("stores the exact chunk outcome atomically and refuses a different account or edited replay", async () => {
    const db = world.handle.db;
    const first = seedDevice(), second = seedDevice();
    writeTx(db, tx => tx.update(haDevice).set({ identifiersJson: '["fixture-hardware"]' }).run());
    const input = batch(first.deviceId, second.deviceId);
    const secondUser = seedUser(world.handle, { username: "fixture-member", name: "Other Member" });
    const listing = browseRegistry(db, { query: "", includeHidden: false });
    expect(JSON.stringify(listing)).not.toMatch(/fixture-hardware|unique-\d/);
    writeTx(db, tx => tx.update(haDevice).set({ nameByUser: "Changed name" })
      .where(eq(haDevice.deviceId, second.deviceId)).run());
    const result = unwrap(await importHaDevices(input));
    expect(result).toEqual({ createdCount: 1, skipped: [{ deviceId: second.deviceId, reason: "ha_import_changed" }] });
    const before = db.select().from(auditLog).all();
    writeTx(db, tx => tx.update(haDevice).set({ removedAtMs: nowMs() }).run());
    expect(unwrap(await importHaDevices(input))).toEqual(result);
    expect(expectRefusal(await importHaDevices({ ...input, category: "hvac" }))).toBe("ha_import_request_conflict");
    const receipt = db.select().from(idempotencyKey).get()!;
    expect(receipt.responseJson).not.toContain("fixture-hardware");
    expect(receipt.responseJson).not.toContain(input.devices[0]!.deviceKey);
    expect(expectRefusal(await importHaDevice({ deviceId: first.deviceId, category: "other", name: "Other",
      idempotencyKey: receipt.key }))).toBe("invalid_request");
    mocks.userId.current = secondUser.id;
    expect(expectRefusal(await importHaDevices(input))).toBe("ha_link_account_changed");
    expect(unwrap(await importHaDevices({ ...input, accountId: secondUser.id }))).toEqual({
      createdCount: 0, skipped: input.devices.map(({ deviceId }) => ({ deviceId, reason: "removed_in_ha" })),
    });
    expect(db.select().from(auditLog).all()).toEqual(before);
  });

  it("requires another look at changed confirmed rooms, preserving software and stable choices", async () => {
    const areaId = newId(), db = world.handle.db;
    writeTx(db, tx => tx.insert(haArea).values({ areaId, name: "Studio", lastSeenMs: nowMs() }).run());
    const first = seedDevice({ areaId }), second = seedDevice({ areaId, entryType: "service" });
    const initial = batch(first.deviceId, second.deviceId);
    unwrap(await decideLocationMapping({ haKind: "area", haId: areaId, locationId: world.locationId, decision: "confirm" }));
    expect(unwrap(await importHaDevices(initial))).toEqual({
      createdCount: 1, skipped: [{ deviceId: first.deviceId, reason: "ha_import_changed" }],
    });
    expect(db.select().from(asset).get()).toMatchObject({ isVirtual: true, locationId: null });
    const refreshed = batch(first.deviceId);
    expect(refreshed.devices[0]?.mappedLocationId).toBe(world.locationId);
    writeTx(db, tx => tx.update(haEntity).set({ liveState: "unavailable", liveAtMs: nowMs() }).run());
    expect(bulkChoice(first.deviceId, "parmair")).toEqual(refreshed.devices[0]);
    expect(unwrap(await importHaDevices(refreshed))).toEqual({ createdCount: 1, skipped: [] });
    expect(db.select().from(asset).where(eq(asset.isVirtual, false)).get()?.locationId).toBe(world.locationId);
  });

  it("rechecks the full device scope even for filtered choices and leaves unrelated devices alone", async () => {
    const db = world.handle.db;
    const first = seedDevice(), second = seedDevice(), third = seedDevice(), fourth = seedDevice();
    const shared = seedDevice(), ignored = seedDevice(), stable = seedDevice();
    const input = batch(first.deviceId, second.deviceId, third.deviceId, fourth.deviceId,
      shared.deviceId, ignored.deviceId, stable.deviceId);
    const selected = bulkChoice(first.deviceId, "filter");
    expect(selected).toEqual(input.devices[0]);
    const at = nowMs();
    writeTx(db, tx => {
      tx.insert(haEntity).values({ deviceId: first.deviceId, registryId: newId(), entityId: "switch.auxiliary",
        domain: "switch", firstSeenMs: at, lastSeenMs: at }).run();
      tx.update(haEntity).set({ uniqueId: "changed-identity" }).where(eq(haEntity.registryId, second.registryId)).run();
      tx.update(haDevice).set({ canonicalBatteryEntityId: third.registryId }).where(eq(haDevice.deviceId, third.deviceId)).run();
      tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, fourth.registryId)).run();
      changeHaReview(tx, world.user.id, [{ kind: "device", registryId: ignored.deviceId }], true);
    });
    unwrap(await importHaDevice({ deviceId: shared.deviceId, name: "Other", category: "other", linkDevice: false,
      entities: [{ registryId: shared.registryId, role: "status" }] }));
    expect(unwrap(await importHaDevices(input))).toEqual({ createdCount: 1, skipped: [
      ...[first, second, third, fourth].map(({ deviceId }) => ({ deviceId, reason: "ha_import_changed" })),
      { deviceId: shared.deviceId, reason: "already_linked" }, { deviceId: ignored.deviceId, reason: "ignored" },
    ] });
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.linkKind, "device")).all()
      .map(row => row.haDeviceId)).toEqual([stable.deviceId]);
  });

  it("refuses an empty import, a moved reading, or an expired destination before creating equipment", async () => {
    const { deviceId } = seedDevice();
    const first = { deviceId, name: "Meter", category: "other" };
    const previous = world.handle.db.select().from(asset).all();
    expect(expectRefusal(await importHaDevice({ ...first, linkDevice: false }))).toBe("ha_import_empty");
    expect(expectRefusal(await importHaDevice({ ...first, locationId: "gone" }))).toBe("equipment_location_unavailable");
    expect(expectRefusal(await importHaDevice({ ...first,
      entities: [{ registryId: seedDevice().registryId, role: "status" }],
    }))).toBe("entity_device_mismatch");
    expect(world.handle.db.select().from(asset).all()).toEqual(previous);
  });

  it("guards changes to the account, room mapping and existing equipment while reviewing a device", async () => {
    const areaId = newId();
    writeTx(world.handle.db, tx => {
      tx.insert(haArea).values({ areaId, name: "Studio", lastSeenMs: nowMs() }).run();
    });
    const { deviceId } = seedDevice({ areaId });
    const input = { deviceId, name: "Desk lamp", category: "other", locationId: world.locationId };
    const review = { accountId: world.user.id, source: null, locationId: null, service: false, linkedAssetId: null };
    expect(expectRefusal(await importHaDevice({ ...input, review: { ...review, accountId: "other" } }))).toBe("ha_link_account_changed");
    unwrap(await decideLocationMapping({ haKind: "area", haId: areaId, locationId: world.locationId, decision: "confirm" }));
    expect(expectRefusal(await importHaDevice({ ...input, review }))).toBe("ha_import_changed");
    const mapped = { ...review, source: "confirmed", locationId: world.locationId };
    const created = unwrap(await importHaDevice({ ...input, review: mapped }));
    expect(expectRefusal(await importHaDevice({ ...input, review: mapped }))).toBe("ha_import_in_use");
    expect(world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.haDeviceId, deviceId)).all()).toHaveLength(1);
    const shared = unwrap(await importHaDevice({ ...input, name: "Shared lighting",
      review: { ...mapped, linkedAssetId: created.assetId } }));
    expect(shared.assetId).not.toBe(created.assetId);
  });

  it("refuses an unknown category", async () => {
    const { deviceId } = seedDevice();
    expect(
      expectRefusal(
        await importHaDevice({ deviceId, name: "x", category: "spaceship" }),
      ),
    ).toBe("unknown_category");
  });

  it("refuses a device that has been removed from the registry", async () => {
    const { deviceId } = seedDevice();
    writeTx(world.handle.db, (tx) => {
      tx.update(haDevice)
        .set({ removedAtMs: nowMs() })
        .where(eq(haDevice.deviceId, deviceId))
        .run();
    });
    expect(
      expectRefusal(await importHaDevice({ deviceId, name: "x", category: "hvac" })),
    ).toBe("device_removed");
  });
});

describe("condition rules", () => {
  it("creates a rule with hysteresis and a fallback part", async () => {
    const partId = seedPart(world, { name: "AAA battery" });
    const { ruleId } = unwrap(
      await upsertConditionRule({
        name: "Low battery",
        kind: "low_battery",
        scope: "all_batteries",
        thresholdPct: 20,
        clearThresholdPct: 35,
        sustainMinutes: 60,
        defaultPartId: partId,
        titleTemplate: "Replace battery: {{asset}}",
      }),
    );
    const row = world.handle.db
      .select()
      .from(conditionRule)
      .where(eq(conditionRule.id, ruleId))
      .get();
    expect(row?.thresholdPct).toBe(20);
    expect(row?.clearThresholdPct).toBe(35);
    expect(row?.defaultPartId).toBe(partId);
    expect(row?.assignmentMode).toBe("shared");
  });

  it("refuses a clear level at or below the low level", async () => {
    expect(
      expectRefusal(
        await upsertConditionRule({
          name: "Bad hysteresis",
          kind: "low_battery",
          scope: "all_batteries",
          thresholdPct: 30,
          clearThresholdPct: 20,
          titleTemplate: "x",
        }),
      ),
    ).toBe("invalid_request");
  });

  it("refuses an asset-scoped rule with no asset", async () => {
    expect(
      expectRefusal(
        await upsertConditionRule({
          name: "Scoped nowhere",
          kind: "low_battery",
          scope: "asset",
          titleTemplate: "x",
        }),
      ),
    ).toBe("invalid_request");
  });

  it("closes open episodes when the rule is switched off, and leaves the tasks alone", async () => {
    const assetId = seedAsset(world);
    const at = nowMs();
    const registryId = newId();
    const deviceId = newId();
    writeTx(world.handle.db, (tx) => {
      tx.insert(haDevice).values({ deviceId, firstSeenMs: at, lastSeenMs: at }).run();
      tx.insert(haEntity)
        .values({
          deviceId,
          registryId,
          entityId: "sensor.thing_battery",
          uniqueId: "u-1",
          platform: "zha",
          domain: "sensor",
          deviceClass: "battery",
          firstSeenMs: at,
          lastSeenMs: at,
        })
        .run();
      tx.update(haDevice).set({ canonicalBatteryEntityId: registryId }).where(eq(haDevice.deviceId, deviceId)).run();
    });
    const { ruleId } = unwrap(
      await upsertConditionRule({
        name: "One entity",
        kind: "low_battery",
        scope: "entity",
        haEntityRegistryId: registryId,
        titleTemplate: "Replace battery: {{asset}}",
      }),
    );
    writeTx(world.handle.db, (tx) => {
      tx.insert(conditionEpisode)
        .values({
          id: newId(),
          ruleId,
          haEntityRegistryId: registryId,
          assetId,
          openedAtMs: at,
          openLocalDate: "2026-09-08",
          createdAtMs: at,
        })
        .run();
    });

    unwrap(await setConditionRuleEnabled({ ruleId, enabled: false }));
    const episode = world.handle.db
      .select()
      .from(conditionEpisode)
      .where(eq(conditionEpisode.ruleId, ruleId))
      .get();
    expect(episode?.closedAtMs).not.toBeNull();
    expect(episode?.closeReason).toBe("rule_disabled");
  });

  it("deletes a rule that has produced nothing", async () => {
    const { ruleId } = unwrap(
      await upsertConditionRule({
        name: "Throwaway",
        kind: "low_battery",
        scope: "all_batteries",
        titleTemplate: "x",
      }),
    );
    unwrap(await deleteConditionRule({ ruleId }));
    expect(world.handle.db.select().from(conditionRule).all()).toHaveLength(0);
  });
});

describe("revoking a listed device", () => {
  it("only revokes another session for the active account and records a single credential-free audit", async () => {
    const db = world.handle.db;
    const other = seedUser(world.handle, { username: "fixture-member", name: "Fixture Member" });
    const now = new Date();
    const expiry = new Date(now.getTime() + 60_000);
    const ids = ["test-session", "second-session", "neighbor-session"];
    writeTx(db, tx => tx.insert(session).values(ids.map((id) => ({
      id, userId: id === "neighbor-session" ? other.id : world.user.id, token: `test-token-${id}`,
      createdAt: now, updatedAt: now, expiresAt: expiry,
    }))).run());
    expect(expectRefusal(await revokeSignedInDevice({ deviceSessionId: "test-session" }))).toBe("current_device");
    unwrap(await revokeSignedInDevice({ deviceSessionId: "neighbor-session" }));
    mocks.userId.current = null;
    expect(expectRefusal(await revokeSignedInDevice({ deviceSessionId: "second-session" }))).toBe("unauthorized");
    mocks.userId.current = world.user.id;
    unwrap(await revokeSignedInDevice({ deviceSessionId: "second-session" }));
    unwrap(await revokeSignedInDevice({ deviceSessionId: "second-session" }));
    expect(db.select({ id: session.id }).from(session).all().map(row => row.id).sort()).toEqual(["neighbor-session", "test-session"]);
    const audit = db.select().from(auditLog).where(eq(auditLog.action, "device_session_revoked")).all();
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actorUserId).toBe(world.user.id);
    expect(JSON.stringify(audit)).not.toContain("test-token-");
  });
});
