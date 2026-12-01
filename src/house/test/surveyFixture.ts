import type { RoomSurveyCapture, RoomSurveySummary } from "../roomSurveyTypes";
import type { HouseRuntime } from "../runtime";
import { stageRoomSurveyReference } from "../xr/pendingRoomSurvey";

declare global {
  interface Window {
    __vhSurveyFixture?: {
      ready(): boolean;
      submit(capture: RoomSurveyCapture): Promise<RoomSurveySummary>;
    };
  }
}

/** Synthetic survey input for browser tests that run without a renderer or a headset. */
export function installSurveyFixture(runtime: HouseRuntime): () => void {
  const fixture = {
    ready: () => {
      const { modelId, fingerprint } = runtime.store.getState();
      return Boolean(modelId && fingerprint);
    },
    submit: (capture: RoomSurveyCapture) => stageRoomSurveyReference(runtime, capture),
  };
  window.__vhSurveyFixture = fixture;
  return () => { if (window.__vhSurveyFixture === fixture) delete window.__vhSurveyFixture; };
}
