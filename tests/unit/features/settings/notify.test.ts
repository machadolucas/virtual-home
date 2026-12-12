/** Registered mobile services determine available destinations. Device names only enrich labels. */
import { describe, expect, it } from "vitest";
import {
  isNotifyService,
  phoneChoices,
  slugifyDeviceName,
  type MobileAppDevice,
} from "@/features/settings/notify";

describe("slugifyDeviceName", () => {
  it("matches Home Assistant's slug rules", () => {
    expect(slugifyDeviceName("Lucas iPhone")).toBe("lucas_iphone");
    expect(slugifyDeviceName("Marja-Helena's iPhone")).toBe("marja_helena_s_iphone");
    expect(slugifyDeviceName("Pixel 8 Pro")).toBe("pixel_8_pro");
  });

  it("strips diacritics rather than dropping the letter", () => {
    expect(slugifyDeviceName("Sähkö Phone")).toBe("sahko_phone");
  });

  it("collapses and trims separators", () => {
    expect(slugifyDeviceName("  A   B  ")).toBe("a_b");
    expect(slugifyDeviceName("---x---")).toBe("x");
  });

  it("produces nothing for a name with no ASCII letters, rather than a wrong slug", () => {
    expect(slugifyDeviceName("日本語")).toBe("");
    expect(slugifyDeviceName("!!!")).toBe("");
  });
});

describe("isNotifyService", () => {
  it("accepts what Home Assistant accepts", () => {
    expect(isNotifyService("notify.mobile_app_fixture_one")).toBe(true);
    expect(isNotifyService("notify.persistent_notification")).toBe(true);
  });

  it("rejects anything else", () => {
    expect(isNotifyService("mobile_app_fixture_one")).toBe(false);
    expect(isNotifyService("notify.Mobile_App")).toBe(false);
    expect(isNotifyService("notify.")).toBe(false);
    expect(isNotifyService("notify.a b")).toBe(false);
    expect(isNotifyService("")).toBe(false);
  });
});

describe("phoneChoices", () => {
  const phone: MobileAppDevice = { deviceId: "d1", displayName: "Fixture phone", model: "Fixture" };
  const key = "notify.mobile_app_fixture_phone";
  it("never proposes a guessed service, even for an exact registry name", () => {
    expect(phoneChoices([phone], [], [])).toEqual([]);
  });
  it("offers a registered address even when a phone was renamed", () => {
    const service = "notify.mobile_app_second";
    expect(phoneChoices([phone], [service], [])).toEqual([
      { label: "Second", haDeviceName: null, model: null, notifyService: service },
    ]);
  });
  it("labels an exact unique match without changing its address", () => {
    expect(phoneChoices([phone], [key], [])[0]).toEqual({
      label: phone.displayName, model: phone.model, notifyService: key, haDeviceName: phone.displayName,
    });
  });
  it("declines ambiguous hints, including two names with the same slug", () => {
    const another = { ...phone, deviceId: "d2", displayName: "Fixture-phone" };
    expect(phoneChoices([phone, another], [key], [])[0]).toMatchObject({ model: null, haDeviceName: null });
  });
  it("keeps the assigned destination hidden even without a registry match", () => {
    expect(phoneChoices([], [key], [key])).toEqual([]);
  });
  it("shows a suffixed service and its base separately", () => {
    expect(phoneChoices([phone], [key, key + "_2"], []).map(item => item.label)).toEqual(["Fixture phone", "Fixture Phone 2"]);
  });
  it("keeps readable labels for phone names that cannot be slugified", () => {
    expect(phoneChoices([{ ...phone, displayName: "!!!" }], [key], [])[0]?.label).toBe("Fixture Phone");
  });
});
