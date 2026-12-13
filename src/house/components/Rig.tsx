"use client";
/* eslint-disable react-hooks/immutability -- `HouseRuntime` is a deliberately mutable,
   non-reactive box handed around by context (see `src/house/runtime.ts`): the imperative layer
   publishes its handles onto it and React never re-renders because of it. The React Compiler
   rule assumes a hook's return value is immutable, which is precisely the assumption this
   design breaks on purpose — the alternative is putting `Object3D`s in React state. */
/**
 * Camera + controls.
 *
 * Drei `CameraControls` (over `camera-controls`) with `makeDefault`, chosen for `fitToBox` (which
 * fits along the *current* view direction, so "preserve orientation" is free), the promise-returning
 * damped `setLookAt`, per-mode axis locking for the plan view, and correct behaviour in ortho.
 *
 * `key={projection}` re-binds the controls cleanly on a projection switch, and the outgoing pose is
 * re-applied without a transition so the view does not jump.
 */
import { useCallback, useEffect, useRef } from "react";
import { OrthographicCamera, PerspectiveCamera, CameraControls } from "@react-three/drei";
import { useThree } from "@react-three/fiber";
import CameraControlsImpl from "camera-controls";
import * as THREE from "three";
import { useDemandFrames } from "../hooks/useDemandFrames";
import { makeCameraApi } from "../hooks/useCameraApi";
import { useHouseRuntime, useHouseStore } from "../hooks/useHouseStore";
import { useReducedMotion } from "../hooks/useReducedMotion";

const ACTION = CameraControlsImpl.ACTION;

export function controlBindings(
  viewMode: "overview" | "floor" | "plan" | "section",
  projection: "perspective" | "ortho",
  tool: "orbit" | "pan" | "select" | "place",
  cameraOverride: boolean,
  panOverride = false,
) {
  const cameraOwnsLeft = cameraOverride || tool === "orbit" || tool === "pan";
  const plan = viewMode === "plan" || tool === "pan" || panOverride;
  return {
    left: cameraOwnsLeft ? (plan ? ACTION.TRUCK : ACTION.ROTATE) : ACTION.NONE,
    right: ACTION.TRUCK,
    wheel: projection === "ortho" ? ACTION.ZOOM : ACTION.DOLLY,
    oneTouch: cameraOwnsLeft ? (plan ? ACTION.TOUCH_TRUCK : ACTION.TOUCH_ROTATE) : ACTION.NONE,
  };
}

export function Rig() {
  const runtime = useHouseRuntime();
  const reduced = useReducedMotion();
  const projection = useHouseStore((s) => s.projection);
  const viewMode = useHouseStore((s) => s.viewMode);
  const tool = useHouseStore((s) => s.tool);
  const cameraOverride = useHouseStore((s) => s.cameraOverride);
  // Input bindings are props because Drei can replace its controls object when the default camera
  // changes. The callback ref also keeps the imperative API pointed at that live instance.
  const controlsRef = useRef<CameraControlsImpl | null>(null);
  const panOverride = useHouseStore((s) => s.panOverride);
  const inputPreset = useHouseStore((s) => s.inputPreset);
  const gl = useThree((s) => s.gl);
  const bindings = controlBindings(viewMode, projection, tool, cameraOverride, panOverride);
  const publishControls = useCallback(
    (controls: CameraControlsImpl | null) => {
      controlsRef.current = controls;
      runtime.controls = controls;
    },
    [runtime],
  );
  const invalidate = useThree((s) => s.invalidate);
  const poseRef = useRef<{ position: THREE.Vector3; target: THREE.Vector3 } | null>(null);

  useDemandFrames(controlsRef);

  // Publish the camera API on the runtime so the chrome, the shortcuts and the test hook all
  // drive the camera through exactly one path.
  useEffect(() => {
    runtime.camera = makeCameraApi(controlsRef, runtime, reduced);
    runtime.controls = controlsRef.current;
    return () => {
      runtime.camera = null;
      runtime.controls = null;
    };
  }, [runtime, reduced, projection]);

  // A prop binds to whichever controls instance Drei currently owns. Reading the ref once in an
  // effect missed internal instance replacement, leaving focus cuts attached to a stale camera.
  const refreshFocusClipping = useCallback(() => runtime.refreshFocusClipping?.(), [runtime]);

  // Remember the outgoing pose so the projection switch is seamless. The controls instance is
  // captured on mount rather than read in the cleanup, because by cleanup time `<CameraControls>`
  // (keyed on the projection) has already been unmounted and the ref cleared.
  useEffect(() => {
    const controls = controlsRef.current;
    return () => {
      if (!controls) return;
      const position = new THREE.Vector3();
      const target = new THREE.Vector3();
      controls.getPosition(position);
      controls.getTarget(target);
      poseRef.current = { position, target };
    };
  }, [projection]);

  useEffect(() => {
    const controls = controlsRef.current;
    if (!controls) return;
    const pose = poseRef.current;
    if (pose) {
      // The drei camera applies its `position` prop after mount; restore the pose after that and
      // force one controls update so the first rendered frame already shows it.
      const restore = () => {
        void controls.setLookAt(
          pose.position.x,
          pose.position.y,
          pose.position.z,
          pose.target.x,
          pose.target.y,
          pose.target.z,
          false,
        );
        controls.update(0);
        invalidate();
      };
      restore();
      const raf = requestAnimationFrame(restore);
      return () => cancelAnimationFrame(raf);
    }
    invalidate();
  }, [projection, invalidate]);

  useEffect(() => {
    const canvas = gl.domElement;
    const wheel = (event: WheelEvent) => {
      if (inputPreset !== "trackpad" || runtime.store.getState().immersiveMode) return;
      const controls = controlsRef.current;
      if (!controls) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
      const dx = Math.max(-200, Math.min(200, event.deltaX * unit));
      const dy = Math.max(-200, Math.min(200, event.deltaY * unit));
      if (event.ctrlKey || event.metaKey) {
        if (projection === "ortho") void controls.zoom(-dy * 0.1, false);
        else void controls.dolly(-dy * Math.max(0.005, controls.distance * 0.01), false);
      } else {
        const height = Math.max(1, canvas.clientHeight);
        const camera = controls.camera;
        const span = camera instanceof THREE.OrthographicCamera ? (camera.top - camera.bottom) / camera.zoom : 2 * controls.distance * Math.tan(THREE.MathUtils.degToRad(45 / 2));
        void controls.truck(-dx * span / height, dy * span / height, false);
      }
      invalidate();
    };
    canvas.addEventListener("wheel", wheel, { capture: true, passive: false });
    return () => canvas.removeEventListener("wheel", wheel, true);
  }, [gl, inputPreset, projection, invalidate, runtime]);

  /**
   * Plan view locks the rig: without this, one stray drag tumbles the camera out of plan, which is
   * the main way an orthographic plan becomes confusing.
   */
  useEffect(() => {
    const controls = controlsRef.current;
    if (!controls) return;
    const planLocked = viewMode === "plan";
    if (planLocked) {
      controls.minPolarAngle = 0;
      controls.maxPolarAngle = 0;
      void controls.rotatePolarTo(0, false);
      controls.azimuthRotateSpeed = 0;
    } else {
      controls.minPolarAngle = 0;
      controls.maxPolarAngle = Math.PI * 0.98;
      controls.azimuthRotateSpeed = 1;
    }
    invalidate();
  }, [viewMode, projection, invalidate]);

  return (
    <>
      {projection === "perspective" ? (
        <PerspectiveCamera makeDefault fov={45} near={0.05} far={500} position={[22, 16, 24]} />
      ) : (
        // Negative `near` so geometry behind the camera plane still renders in a plan view.
        <OrthographicCamera makeDefault near={-200} far={400} position={[22, 16, 24]} zoom={40} />
      )}
      <CameraControls
        key={projection}
        ref={publishControls}
        enabled
        onUpdate={refreshFocusClipping}
        mouseButtons-left={bindings.left}
        mouseButtons-right={bindings.right}
        mouseButtons-wheel={bindings.wheel}
        touches-one={bindings.oneTouch}
        touches-two={projection === "ortho" ? ACTION.TOUCH_ZOOM_TRUCK : ACTION.TOUCH_DOLLY_TRUCK}
        makeDefault
        smoothTime={reduced ? 0 : viewMode === "floor" ? 0.1 : 0.25}
        draggingSmoothTime={reduced ? 0 : 0.125}
        minDistance={0.6}
        maxDistance={140}
      />
    </>
  );
}
