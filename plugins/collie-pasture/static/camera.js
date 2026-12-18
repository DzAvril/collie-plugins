/* Decoupled 2D World Camera abstraction (1920x1080 virtual world, smooth pan/zoom, followTarget extension). */
(function (global) {
  "use strict";

  const WORLD_W = 1920;
  const WORLD_H = 1080;
  const DEFAULT_MIN_SCALE = 0.45;
  const DEFAULT_MAX_SCALE = 2.4;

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
      initialized: false,
    };

    function computeMinCoverScale() {
      const sx = state.viewW / Math.max(1, state.worldW);
      const sy = state.viewH / Math.max(1, state.worldH);
      return Math.max(state.minScale, Math.min(sx, sy) * 0.92);
    }

    function clampTranslation(tx, ty, scale) {
      const sw = state.worldW * scale;
      const sh = state.worldH * scale;
      let nextTx = tx;
      let nextTy = ty;
      if (sw <= state.viewW) {
        nextTx = (state.viewW - sw) / 2;
      } else {
        const marginX = Math.min(48, state.viewW * 0.04);
        nextTx = clamp(tx, state.viewW - sw - marginX, marginX);
      }
      if (sh <= state.viewH) {
        nextTy = (state.viewH - sh) / 2;
      } else {
        const marginY = Math.min(48, state.viewH * 0.04);
        nextTy = clamp(ty, state.viewH - sh - marginY, marginY);
      }
      return { tx: nextTx, ty: nextTy };
    }

    function setWorldSize(w, h) {
      state.worldW = Math.max(320, Number(w || WORLD_W));
      state.worldH = Math.max(200, Number(h || WORLD_H));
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
        // Keep current world center anchored across resizes
        const center = screenToWorld(prevW / 2, prevH / 2);
        const minS = computeMinCoverScale();
        state.targetScale = clamp(state.targetScale, minS, state.maxScale);
        state.scale = clamp(state.scale, minS, state.maxScale);
        const cl = clampTranslation(
          state.viewW / 2 - center.x * state.targetScale,
          state.viewH / 2 - center.y * state.targetScale,
          state.targetScale
        );
        state.targetTx = state.tx = cl.tx;
        state.targetTy = state.ty = cl.ty;
      }
    }

    /**
     * Frame the meadow cleanly: fills the viewport edge-to-edge (cover-like on near-16:9 screens)
     * while guaranteeing all primary landmarks remain visible.
     */
    function fitWorld(animate) {
      state.followTarget = null;
      const sx = state.viewW / state.worldW;
      const sy = state.viewH / state.worldH;
      const contain = Math.min(sx, sy);
      const cover = Math.max(sx, sy);
      // Prefer full-bleed cover when aspect ratio is close to 16:9 (up to 16% crop), else gentle contain-blend
      const s = clamp(cover <= contain * 1.18 ? cover : contain * 1.06, state.minScale, state.maxScale);
      const tx = (state.viewW - state.worldW * s) / 2;
      const ty = (state.viewH - state.worldH * s) / 2;
      state.targetScale = s;
      state.targetTx = tx;
      state.targetTy = ty;
      if (!animate) {
        state.scale = s;
        state.tx = tx;
        state.ty = ty;
      }
    }

    function focusWorldRect(rx, ry, rw, rh, pad) {
      state.followTarget = null;
      const p = pad ?? 90;
      const sx = (state.viewW - p * 2) / Math.max(220, rw);
      const sy = (state.viewH - p * 2) / Math.max(180, rh);
      const nextScale = clamp(Math.min(sx, sy, 1.55), computeMinCoverScale(), state.maxScale);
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
        ? clamp(desiredScale, computeMinCoverScale(), state.maxScale)
        : state.targetScale;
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
      const minS = computeMinCoverScale();
      const nextScale = clamp(state.targetScale * factor, minS, state.maxScale);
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
          lockScale: opts.scale ? clamp(opts.scale, state.minScale, state.maxScale) : null,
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
      if (state.followTarget) {
        const pt = typeof state.followTarget === "function" ? state.followTarget() : state.followTarget;
        if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
          const desiredScale = state.followOpts.lockScale || state.targetScale;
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
      state.scale += (state.targetScale - state.scale) * alpha;
      state.tx += (state.targetTx - state.tx) * alpha;
      state.ty += (state.targetTy - state.ty) * alpha;

      if (!state.followTarget && isSettled()) {
        state.scale = state.targetScale;
        state.tx = state.targetTx;
        state.ty = state.targetTy;
        return true;
      }
      return false;
    }

    return {
      state,
      setWorldSize,
      setViewport,
      fitWorld,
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
