/* Decoupled 2D World Camera abstraction (2784x1566 2x-area virtual world, smooth pan/zoom, followTarget extension). */
(function (global) {
  "use strict";

  const WORLD_W = 2784;
  const WORLD_H = 1566;
  const REF_VIEW_W = 1920;
  const REF_VIEW_H = 1080;
  const COMFORT_SCALE_MIN = 0.78;
  const COMFORT_SCALE_MAX = 1.05;
  const DEFAULT_FOCUS_X_RATIO = 0.5;
  const DEFAULT_FOCUS_Y_RATIO = 0.615;
  const DEFAULT_MIN_SCALE = 0.25;
  const DEFAULT_MAX_SCALE = 2.4;
  const VALID_ZOOM_MODES = new Set(["comfort", "panorama", "close"]);
  const CLOSE_ZOOM_FACTOR = 1.22;

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  /**
   * Create a world-space Camera decoupled from viewport pixels.
   * All entities live in world coordinates [0..worldW, 0..worldH].
   * Includes followTarget extension point for future walkable farmer avatar & smooth tracking.
   */
  function createCamera(opts) {
    const cfg = opts || {};
    const state = {
      worldW: Number(cfg.worldW || WORLD_W),
      worldH: Number(cfg.worldH || WORLD_H),
      minScale: Number(cfg.minScale || DEFAULT_MIN_SCALE),
      maxScale: Number(cfg.maxScale || DEFAULT_MAX_SCALE),
      viewW: 1280,
      viewH: 720,
      scale: 1,
      tx: 0,
      ty: 0,
      targetScale: 1,
      targetTx: 0,
      targetTy: 0,
      // Extension point: smooth followTarget ({ x, y } or () => ({ x, y }))
      followTarget: null,
      followOpts: { lerp: 5.5, deadzone: 24, lockScale: null },
      defaultZoomMode: VALID_ZOOM_MODES.has(String(cfg.defaultZoomMode || "")) ? String(cfg.defaultZoomMode) : "comfort",
      initialized: false,
    };

    function computeCoverScale() {
      const sx = state.viewW / Math.max(1, state.worldW);
      const sy = state.viewH / Math.max(1, state.worldH);
      return Math.max(sx, sy);
    }

    function computeMinZoomScale() {
      return Math.max(state.minScale, computeCoverScale());
    }

    function computeMaxZoomScale() {
      return Math.max(state.maxScale, computeMinZoomScale());
    }

    function isExpandedWorld() {
      return state.worldW > REF_VIEW_W + 1 || state.worldH > REF_VIEW_H + 1;
    }

    /**
     * Compute the 1:1 comfortable character scale equivalent to framing the original 1920x1080 map.
     * On 1440x900 with the 2784x1566 world this yields ~0.833 so sheep & nameplates stay full-sized
     * while the 2x map extends beyond the viewport for panning/minimap exploration.
     */
    function computeDefaultScale() {
      const minS = computeMinZoomScale();
      const maxS = computeMaxZoomScale();
      const worldCover = computeCoverScale();
      if (!isExpandedWorld()) {
        return clamp(worldCover, minS, maxS);
      }
      const refSx = state.viewW / REF_VIEW_W;
      const refSy = state.viewH / REF_VIEW_H;
      const refContain = Math.min(refSx, refSy);
      const refCover = Math.max(refSx, refSy);
      const refScale = refCover <= refContain * 1.18 ? refCover : refContain * 1.06;
      return clamp(
        Math.max(worldCover, clamp(refScale, COMFORT_SCALE_MIN, COMFORT_SCALE_MAX)),
        minS,
        maxS
      );
    }

    function clampTranslation(tx, ty, scale) {
      const sw = state.worldW * scale;
      const sh = state.worldH * scale;
      let nextTx = tx;
      let nextTy = ty;
      if (sw <= state.viewW) {
        nextTx = (state.viewW - sw) / 2;
      } else {
        // Strict edge clamping: never expose black bars while panning
        nextTx = clamp(tx, state.viewW - sw, 0);
      }
      if (sh <= state.viewH) {
        nextTy = (state.viewH - sh) / 2;
      } else {
        nextTy = clamp(ty, state.viewH - sh, 0);
      }
      return { tx: nextTx, ty: nextTy };
    }

    function clampState() {
      const minS = computeMinZoomScale();
      const maxS = computeMaxZoomScale();
      state.targetScale = clamp(state.targetScale, minS, maxS);
      state.scale = clamp(state.scale, minS, maxS);
      const clTarget = clampTranslation(state.targetTx, state.targetTy, state.targetScale);
      state.targetTx = clTarget.tx;
      state.targetTy = clTarget.ty;
      const clCur = clampTranslation(state.tx, state.ty, state.scale);
      state.tx = clCur.tx;
      state.ty = clCur.ty;
    }

    function setWorldSize(w, h) {
      state.worldW = Math.max(320, Number(w || WORLD_W));
      state.worldH = Math.max(200, Number(h || WORLD_H));
      if (state.initialized) {
        clampState();
      }
    }

    function setViewport(w, h) {
      const prevW = state.viewW;
      const prevH = state.viewH;
      state.viewW = Math.max(240, Number(w || 1280));
      state.viewH = Math.max(180, Number(h || 720));
      if (!state.initialized) {
        fitWorld(false);
        state.initialized = true;
      } else if (prevW !== state.viewW || prevH !== state.viewH) {
        // Keep current world center anchored across resizes while enforcing cover minScale
        const center = screenToWorld(prevW / 2, prevH / 2);
        const minS = computeMinZoomScale();
        const maxS = computeMaxZoomScale();
        state.targetScale = clamp(state.targetScale, minS, maxS);
        state.scale = clamp(state.scale, minS, maxS);
        const clTarget = clampTranslation(
          state.viewW / 2 - center.x * state.targetScale,
          state.viewH / 2 - center.y * state.targetScale,
          state.targetScale
        );
        const clCur = state.scale === state.targetScale
          ? clTarget
          : clampTranslation(
              state.viewW / 2 - center.x * state.scale,
              state.viewH / 2 - center.y * state.scale,
              state.scale
            );
        state.targetTx = clTarget.tx;
        state.targetTy = clTarget.ty;
        state.tx = clCur.tx;
        state.ty = clCur.ty;
      }
    }

    function setDefaultZoomMode(mode) {
      const m = String(mode || "").trim().toLowerCase();
      state.defaultZoomMode = VALID_ZOOM_MODES.has(m) ? m : "comfort";
      return state.defaultZoomMode;
    }

    /**
     * Default landing & Space-reset view: respects configured defaultZoomMode
     * ("comfort" = 1:1 character scale, "panorama" = full-world overview, "close" = 1.22x close-up).
     */
    function fitWorld(animate) {
      if (state.defaultZoomMode === "panorama") {
        fitPanorama(animate);
        return;
      }
      state.followTarget = null;
      const baseScale = computeDefaultScale();
      const s = state.defaultZoomMode === "close"
        ? clamp(baseScale * CLOSE_ZOOM_FACTOR, computeMinZoomScale(), computeMaxZoomScale())
        : baseScale;
      const focusX = state.worldW * DEFAULT_FOCUS_X_RATIO;
      const focusY = state.worldH * (isExpandedWorld() ? DEFAULT_FOCUS_Y_RATIO : 0.5);
      const cl = clampTranslation(
        state.viewW / 2 - focusX * s,
        state.viewH / 2 - focusY * s,
        s
      );
      state.targetScale = s;
      state.targetTx = cl.tx;
      state.targetTy = cl.ty;
      if (!animate) {
        state.scale = s;
        state.tx = cl.tx;
        state.ty = cl.ty;
      }
    }

    /**
     * Panoramic full-world framing (widest borderless cover framing without exposing background bars).
     */
    function fitPanorama(animate) {
      state.followTarget = null;
      const s = clamp(computeCoverScale(), computeMinZoomScale(), computeMaxZoomScale());
      const cl = clampTranslation(
        (state.viewW - state.worldW * s) / 2,
        (state.viewH - state.worldH * s) / 2,
        s
      );
      state.targetScale = s;
      state.targetTx = cl.tx;
      state.targetTy = cl.ty;
      if (!animate) {
        state.scale = s;
        state.tx = cl.tx;
        state.ty = cl.ty;
      }
    }

    function focusWorldRect(rx, ry, rw, rh, pad) {
      state.followTarget = null;
      const p = pad ?? 90;
      const sx = (state.viewW - p * 2) / Math.max(220, rw);
      const sy = (state.viewH - p * 2) / Math.max(180, rh);
      const nextScale = clamp(Math.min(sx, sy, 1.35), computeMinZoomScale(), computeMaxZoomScale());
      const cl = clampTranslation(
        state.viewW / 2 - (rx + rw / 2) * nextScale,
        state.viewH / 2 - (ry + rh / 2) * nextScale,
        nextScale
      );
      state.targetScale = nextScale;
      state.targetTx = cl.tx;
      state.targetTy = cl.ty;
    }

    function focusWorldPoint(wx, wy, desiredScale) {
      const nextScale = desiredScale
        ? clamp(desiredScale, computeMinZoomScale(), computeMaxZoomScale())
        : clamp(state.targetScale, computeMinZoomScale(), computeMaxZoomScale());
      const cl = clampTranslation(
        state.viewW / 2 - wx * nextScale,
        state.viewH / 2 - wy * nextScale,
        nextScale
      );
      state.targetScale = nextScale;
      state.targetTx = cl.tx;
      state.targetTy = cl.ty;
    }

    function zoomBy(factor, screenCx, screenCy) {
      const px = screenCx ?? state.viewW / 2;
      const py = screenCy ?? state.viewH / 2;
      const minS = computeMinZoomScale();
      const maxS = computeMaxZoomScale();
      const nextScale = clamp(state.targetScale * factor, minS, maxS);
      const wx = (px - state.targetTx) / state.targetScale;
      const wy = (py - state.targetTy) / state.targetScale;
      const cl = clampTranslation(px - wx * nextScale, py - wy * nextScale, nextScale);
      state.targetScale = nextScale;
      state.targetTx = cl.tx;
      state.targetTy = cl.ty;
    }

    function panImmediate(nextTx, nextTy) {
      state.followTarget = null;
      const cl = clampTranslation(nextTx, nextTy, state.scale);
      state.targetTx = state.tx = cl.tx;
      state.targetTy = state.ty = cl.ty;
    }

    function setFollowTarget(target, opts) {
      state.followTarget = target || null;
      if (opts) {
        state.followOpts = {
          lerp: Number(opts.lerp || 5.5),
          deadzone: Number(opts.deadzone ?? 24),
          lockScale: opts.scale ? clamp(opts.scale, computeMinZoomScale(), computeMaxZoomScale()) : null,
        };
      }
    }

    function worldToScreen(wx, wy) {
      return {
        x: wx * state.scale + state.tx,
        y: wy * state.scale + state.ty,
      };
    }

    function worldToScreenTarget(wx, wy) {
      return {
        x: wx * state.targetScale + state.targetTx,
        y: wy * state.targetScale + state.targetTy,
      };
    }

    function screenToWorld(sx, sy) {
      return {
        x: (sx - state.tx) / state.scale,
        y: (sy - state.ty) / state.scale,
      };
    }

    function getViewportWorldRect() {
      return {
        x: -state.tx / state.scale,
        y: -state.ty / state.scale,
        w: state.viewW / state.scale,
        h: state.viewH / state.scale,
      };
    }

    function applyTransform(ctx) {
      ctx.translate(state.tx, state.ty);
      ctx.scale(state.scale, state.scale);
    }

    function isSettled() {
      if (state.followTarget) return false;
      return (
        Math.abs(state.scale - state.targetScale) < 0.0008 &&
        Math.abs(state.tx - state.targetTx) < 0.35 &&
        Math.abs(state.ty - state.targetTy) < 0.35
      );
    }

    function step(dt) {
      // Smoothly track followTarget when active (future walkable farmer / Collie follow mode)
      const minS = computeMinZoomScale();
      const maxS = computeMaxZoomScale();
      if (state.followTarget) {
        const pt = typeof state.followTarget === "function" ? state.followTarget() : state.followTarget;
        if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
          const desiredScale = clamp(state.followOpts.lockScale || state.targetScale, minS, maxS);
          const desiredTx = state.viewW / 2 - pt.x * desiredScale;
          const desiredTy = state.viewH / 2 - pt.y * desiredScale;
          const cl = clampTranslation(desiredTx, desiredTy, desiredScale);
          const dist = Math.hypot(cl.tx - state.targetTx, cl.ty - state.targetTy);
          if (dist > state.followOpts.deadzone) {
            state.targetScale = desiredScale;
            state.targetTx = cl.tx;
            state.targetTy = cl.ty;
          }
        }
      }

      const speed = state.followTarget ? state.followOpts.lerp : 11.5;
      const alpha = 1 - Math.exp(-speed * Math.max(0.001, dt));
      state.scale = clamp(state.scale + (state.targetScale - state.scale) * alpha, minS, maxS);
      const clStep = clampTranslation(
        state.tx + (state.targetTx - state.tx) * alpha,
        state.ty + (state.targetTy - state.ty) * alpha,
        state.scale
      );
      state.tx = clStep.tx;
      state.ty = clStep.ty;

      if (!state.followTarget && isSettled()) {
        state.scale = clamp(state.targetScale, minS, maxS);
        const clFinal = clampTranslation(state.targetTx, state.targetTy, state.scale);
        state.tx = state.targetTx = clFinal.tx;
        state.ty = state.targetTy = clFinal.ty;
        return true;
      }
      return false;
    }

    return {
      state,
      setWorldSize,
      setViewport,
      clampState,
      setDefaultZoomMode,
      getDefaultZoomMode: () => state.defaultZoomMode,
      computeCoverScale,
      computeDefaultScale,
      computeMinZoomScale,
      computeMaxZoomScale,
      fitWorld,
      resetCamera: fitWorld,
      fitPanorama,
      focusWorldRect,
      focusWorldPoint,
      zoomBy,
      panImmediate,
      setFollowTarget,
      getFollowTarget: () => state.followTarget,
      worldToScreen,
      worldToScreenTarget,
      screenToWorld,
      getViewportWorldRect,
      applyTransform,
      isSettled,
      step,
    };
  }

  /**
   * Pure coordinate mapping from minimap-local pixel (x, y) to clamped world coordinates (wx, wy).
   */
  function minimapPointToWorld({ x, y, width, height, worldW, worldH }) {
    const mw = Math.max(1, Number(width || 168));
    const mh = Math.max(1, Number(height || 96));
    const ww = Math.max(1, Number(worldW || WORLD_W));
    const wh = Math.max(1, Number(worldH || WORLD_H));
    const nx = clamp(Number(x || 0) / mw, 0, 1);
    const ny = clamp(Number(y || 0) / mh, 0, 1);
    return {
      x: Math.round(nx * ww * 10) / 10,
      y: Math.round(ny * wh * 10) / 10,
    };
  }

  const api = Object.freeze({
    WORLD_W,
    WORLD_H,
    minimapPointToWorld,
    createCamera,
  });

  global.ColliePastureCamera = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
