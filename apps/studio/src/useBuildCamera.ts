import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { BuildPosition, TourWaypoint } from "@voxel/workflow-kernel/buildInspection";
import { acceptsMovementKey, eyeHeight, fits, freeCameraKeys, grounded, moveFreeCamera, moveThroughBuild,
  poseDirection, secondsPerStop, standOnFloor, tourPose, type NavigationMode } from "./buildNavigation";
import type { BuildRenderer } from "./buildRenderer";
import type { Size } from "./scene";
import type { AgentWalk, TourMotion } from "./agentNavigation";

type Movement = {
  mode: NavigationMode; feet: BuildPosition; yaw: number; pitch: number; vertical: number; focusDistance: number;
  view: BuildRenderer; preview: ReturnType<BuildRenderer["captureFrame"]>;
};
type Playback = { elapsed: number; duration: number; paused: boolean; rate: number };

function cameraLocation(state: Movement) {
  return state.mode === "free" ? { ...state.feet, y: state.feet.y + eyeHeight } : state.feet;
}

function showMovementPose(view: BuildRenderer, { feet, yaw, pitch, focusDistance }: Movement) {
  const eye = { ...feet, y: feet.y + eyeHeight };
  const target = moveFreeCamera(eye, yaw, pitch, { forward: focusDistance });
  view.showPose({ eye, target, projection: "perspective", scale: 1 });
}

export function useBuildCamera(renderer: RefObject<BuildRenderer | null>, size: Size, resetKey: string) {
  const [mode, setMode] = useState<NavigationMode>();
  const [playing, setPlaying] = useState(false);
  const [playback, setPlayback] = useState<Playback>();
  const [location, setLocation] = useState<BuildPosition>();
  const movement = useRef<Movement | null>(null);
  const keys = useRef(new Set<string>());
  const frame = useRef(0);
  const jump = useRef(false);
  const afterPlayback = useRef<(() => void) | undefined>(undefined);
  const tour = useRef<{ motion: TourMotion; progress: Playback; onFrame?: (time: number) => void } | undefined>(undefined);

  function clearFrame() {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    keys.current.clear();
    jump.current = false;
  }

  function resetActivity() {
    clearFrame();
    const active = movement.current;
    movement.current = null;
    afterPlayback.current = undefined;
    tour.current = undefined;
    if (active && renderer.current === active.view) active.view.restoreFrame(active.preview);
  }

  function stop() {
    const callback = afterPlayback.current;
    resetActivity();
    setMode(undefined);
    setLocation(undefined);
    setPlaying(false);
    setPlayback(undefined);
    callback?.();
  }

  useLayoutEffect(() => {
    stop();
    // Restore before the viewport saves its frame during teardown or fits the next project.
    return resetActivity;
  }, [resetKey]);

  function start(mode: NavigationMode, entry?: AgentWalk) {
    const view = renderer.current;
    if (!view) return false;
    const previous = movement.current?.view === view ? movement.current : null;
    const pose = view.cameraPose();
    const direction = poseDirection(pose);
    let feet = entry?.feet ?? previous?.feet;
    let yaw = entry?.yaw ?? Math.atan2(direction.x, direction.z);
    const pitch = Math.asin(direction.y);
    if (mode === "free") {
      feet = { ...pose.eye, y: pose.eye.y - eyeHeight };
      if (Math.hypot(direction.x, direction.z) < 1e-8) yaw = Math.PI;
    } else if (!entry && previous?.mode === "free" && feet && !fits(feet, view.collides)) {
      feet = undefined;
    } else if (!feet && mode === "fly") feet = { ...pose.eye, y: Math.max(0, pose.eye.y - eyeHeight) };
    if (!feet) {
      for (const z of [size.length - 0.5, size.length + 0.5]) {
        feet = standOnFloor(size.width / 2, z, view.collides);
        if (feet) break;
      }
      yaw = Math.PI;
    }
    if (!feet) return false;
    if (previous) clearFrame();
    else stop();
    const preview = previous?.preview ?? view.captureFrame();
    const focusDistance = mode === "free" ? Math.max(0.65, Math.hypot(
      pose.eye.x - pose.target.x, pose.eye.y - pose.target.y, pose.eye.z - pose.target.z)) : 1;
    const state: Movement = { feet, mode, yaw, pitch: entry || !previous && mode === "walk" ? 0 : pitch, vertical: 0, focusDistance, view, preview };
    movement.current = state;
    setLocation(cameraLocation(state));
    setMode(mode);
    showMovementPose(view, state);
    let last = performance.now();
    let nextLocationUpdate = 0;
    function tick(now: number) {
      const { view } = state;
      if (movement.current !== state || renderer.current !== view) return;
      const dt = Math.min(0.04, Math.max(0, (now - last) / 1000));
      last = now;
      let nextFeet = state.feet;
      if (state.mode === "free") {
        if (keys.current.size) nextFeet = moveFreeCamera(state.feet, state.yaw, state.pitch, freeCameraKeys(keys.current, dt));
      } else nextFeet = movePlayer(state, dt, view);
      if (state.feet.x !== nextFeet.x || state.feet.y !== nextFeet.y || state.feet.z !== nextFeet.z) {
        state.feet = nextFeet;
        showMovementPose(view, state);
        if (now >= nextLocationUpdate) {
          setLocation(cameraLocation(state));
          nextLocationUpdate = now + 85;
        }
      }
      frame.current = requestAnimationFrame(tick);
    }
    frame.current = requestAnimationFrame(tick);
    return true;
  }

  function movePlayer(state: Movement, dt: number, view: BuildRenderer) {
    const forward = Number(keys.current.has("KeyW")) - Number(keys.current.has("KeyS"));
    const strafe = Number(keys.current.has("KeyD")) - Number(keys.current.has("KeyA"));
    const lift = Number(keys.current.has("Space")) - Number(keys.current.has("ShiftLeft") || keys.current.has("ShiftRight"));
    const walk = state.mode === "walk";
    const pace = (walk ? 3.8 : 6.5) * dt / Math.max(1, Math.hypot(forward, strafe, walk ? 0 : lift));
    const sin = Math.sin(state.yaw);
    const cos = Math.cos(state.yaw);
    if (walk) {
      if (jump.current && grounded(state.feet, view.collides)) state.vertical = 7.1;
      jump.current = false;
      state.vertical = Math.max(-24, state.vertical - 19 * dt);
    }
    const result = moveThroughBuild(state.feet, {
      x: (sin * forward - cos * strafe) * pace,
      y: walk ? state.vertical * dt : lift * pace,
      z: (cos * forward + sin * strafe) * pace,
    }, walk, view.collides);
    if (!result.clearVertical) state.vertical = 0;
    return result.feet;
  }

  function look(dx: number, dy: number) {
    const state = movement.current;
    const view = renderer.current;
    if (!state || state.view !== view) return;
    state.yaw -= dx * 0.004;
    state.pitch = Math.min(1.54, Math.max(-1.54, state.pitch - dy * 0.004));
    showMovementPose(view, state);
  }

  function key(code: string, down: boolean) {
    if (!movement.current || !acceptsMovementKey(movement.current.mode, code)) return false;
    if (down) {
      if (code === "Space" && !keys.current.has(code)) jump.current = true;
      keys.current.add(code);
    } else {
      keys.current.delete(code);
      setLocation(cameraLocation(movement.current));
    }
    return true;
  }

  function translateFree(offset: Parameters<typeof moveFreeCamera>[3]) {
    const state = movement.current;
    const view = renderer.current;
    if (state?.mode !== "free" || state.view !== view) return;
    state.feet = moveFreeCamera(state.feet, state.yaw, state.pitch, offset);
    showMovementPose(view, state);
    setLocation(cameraLocation(state));
  }

  function overview() {
    const free = movement.current?.mode === "free";
    if (!free) stop();
    renderer.current?.fit();
    if (free) start("free");
  }

  function playMotion(motion: TourMotion, onStop?: () => void, onFrame?: (time: number) => void) {
    const view = renderer.current;
    if (!view) return false;
    stop();
    afterPlayback.current = onStop;
    const progress: Playback = { elapsed: 0, duration: motion.seconds, paused: false, rate: 1 };
    tour.current = { motion, progress, onFrame };
    setPlaying(true);
    setPlayback({ ...progress });
    onFrame?.(0);
    view.showPose(motion.poseAt(0));
    let last = performance.now(), nextUpdate = 0;
    function tick(now: number) {
      if (tour.current?.progress !== progress) return;
      if (!progress.paused) {
        progress.elapsed = Math.min(motion.seconds, progress.elapsed + (now - last) * progress.rate / 1000);
        onFrame?.(progress.elapsed);
        view?.showPose(motion.poseAt(progress.elapsed));
        if (now >= nextUpdate) { setPlayback({ ...progress }); nextUpdate = now + 80; }
      }
      last = now;
      if (progress.elapsed < motion.seconds) frame.current = requestAnimationFrame(tick);
      else stop();
    }
    frame.current = requestAnimationFrame(tick);
    return true;
  }

  function play(waypoints: readonly TourWaypoint[]) {
    if (waypoints.length < 2) return false;
    return playMotion({ seconds: (waypoints.length - 1) * secondsPerStop, poseAt: time => tourPose(waypoints, time) });
  }

  function goTo(waypoint: TourWaypoint) {
    stop();
    renderer.current?.showPose(waypoint);
  }

  function updatePlayback(next: Partial<Playback>) {
    if (!tour.current) return;
    const { motion, progress, onFrame } = tour.current;
    Object.assign(progress, next);
    if (next.elapsed !== undefined) {
      onFrame?.(progress.elapsed);
      renderer.current?.showPose(motion.poseAt(progress.elapsed));
    }
    setPlayback({ ...progress });
  }

  return { mode, playing, playback, updatePlayback, location, start, stop, look, key, translateFree, overview,
    play, playMotion, goTo, clearKeys: () => keys.current.clear() };
}
