/* Studio Ghibli 2.5D Hand-Painted Sprite-Sheet Creature Renderer (4-Direction × 4-Frame Gait):
   - Zero procedural stick-figure drawing; uses despill-keyed 1024x512 RGBA sprite sheets (256x256/cell, baseline Y=242)
   - Row 0 = SE (front-right), horizontal mirror = SW (front-left)
   - Row 1 = NE (back-right), horizontal mirror = NW (back-left)
   - Pre-baked soft radial-gradient contact shadow (rgba(18,34,20,0.28) -> 0, zero hard border)
   - Pure GPU drawImage per frame (strict 60fps budget)
*/
(function (global) {
  "use strict";

  const DIRECTIONS = Object.freeze(["SE", "SW", "NE", "NW"]);
  const SHEET_CELL = 256;
  const SHEET_ANCHOR_X = 0.50;
  const SHEET_ANCHOR_Y = 242 / 256; // Exact foot baseline locked by scripts/process_sheets.py

  const SHEEP_BASE_H = 114;
  const PET_BASE_H = 132;

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  /**
   * Resolve 4-direction 2.5D facing from velocity (vx, vy) with hysteresis to avoid direction jitter.
   * SE = front-right (+x, +y), SW = front-left (-x, +y), NE = back-right (+x, -y), NW = back-left (-x, -y)
   */
  function resolveDirection(vx, vy, prevDir) {
    const speed = Math.hypot(vx, vy);
    if (speed < 2.5) return prevDir || "SE";
    const wasRight = !prevDir || prevDir === "SE" || prevDir === "NE";
    const wasFront = !prevDir || prevDir === "SE" || prevDir === "SW";
    const isRight = Math.abs(vx) > 3.5 ? vx >= 0 : wasRight;
    const isFront = vy < -4.0 ? false : (vy > 2.2 ? true : wasFront);
    if (isFront) return isRight ? "SE" : "SW";
    return isRight ? "NE" : "NW";
  }

  // Pre-bake silky-soft radial-gradient contact shadow canvases ONCE (day & night) — zero per-frame gradient allocation!
  let softShadowDay = null;
  let softShadowNight = null;

  function buildSoftShadow(centerRgba, midRgba) {
    if (typeof document === "undefined") return null;
    const c = document.createElement("canvas");
    c.width = 160;
    c.height = 80;
    const gctx = c.getContext("2d");
    gctx.save();
    gctx.translate(80, 40);
    gctx.scale(80, 40);
    const grad = gctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    grad.addColorStop(0.0, centerRgba);
    grad.addColorStop(0.48, midRgba);
    grad.addColorStop(0.82, "rgba(18, 34, 20, 0.04)");
    grad.addColorStop(1.0, "rgba(18, 34, 20, 0)");
    gctx.fillStyle = grad;
    gctx.beginPath();
    gctx.arc(0, 0, 1, 0, Math.PI * 2);
    gctx.fill();
    gctx.restore();
    return c;
  }

  /**
   * Draw a soft radial-gradient ground contact shadow directly beneath hooves (zero hard edges!).
   */
  function drawContactShadow(ctx, x, y, rx, ry, nightAlpha) {
    const isNight = (nightAlpha || 0) > 0.5;
    if (!softShadowDay) {
      softShadowDay = buildSoftShadow("rgba(18, 34, 20, 0.28)", "rgba(18, 34, 20, 0.14)");
      softShadowNight = buildSoftShadow("rgba(6, 14, 18, 0.38)", "rgba(6, 14, 18, 0.18)");
    }
    const img = isNight ? softShadowNight : softShadowDay;
    if (img) {
      ctx.drawImage(img, x - rx, y - ry, rx * 2, ry * 2);
      return;
    }
    // Non-DOM fallback
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(rx, ry);
    const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    grad.addColorStop(0, isNight ? "rgba(6, 14, 18, 0.38)" : "rgba(18, 34, 20, 0.28)");
    grad.addColorStop(1, "rgba(18, 34, 20, 0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /**
   * Draw a neat slate-blue mini alarm clock badge above a napping scheduled Topic Sheep.
   */
  function drawMiniAlarmClock(ctx, cx, cy, sc, clock, skinScene) {
    const r = 8.5 * sc;
    const ring = Math.sin(clock * 2.4) * 0.06;
    const bodyCol = (skinScene && skinScene.clockColor) || "#3f7196";
    const trimCol = (skinScene && skinScene.clockTrim) || "#4d7ea3";
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(ring);
    ctx.fillStyle = trimCol;
    ctx.strokeStyle = (skinScene && skinScene.foliageStyle === "shanshui") ? "#faf5ea" : "#ffffff";
    ctx.lineWidth = 1.4 * sc;
    ctx.beginPath();
    ctx.arc(-r * 0.68, -r * 0.72, r * 0.36, 0, Math.PI * 2);
    ctx.arc(r * 0.68, -r * 0.72, r * 0.36, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = bodyCol;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#f4f8fb";
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.70, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#2b4d68";
    ctx.lineWidth = Math.max(1.1, 1.5 * sc);
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -r * 0.46);
    ctx.moveTo(0, 0);
    ctx.lineTo(r * 0.36, r * 0.14);
    ctx.stroke();
    ctx.restore();
  }

  /**
   * Procedural walking/running gait transform for `sheetLayout: "single"` sprites.
   * Pivots around the grounded foot anchor (0, 0):
   *  - Waddle tilt: sinusoidal ±5.8° (walk) / ±7.6° (run), smoothly blended by intensity [0..1]
   *  - Hop + Squash & Stretch: crisp upward hop per step, slight squash on landing, slight stretch at lift apex
   *  - Ground contact shadow scale: subtly shrinks with hop height and returns to 1.0 on landing
   */
  function computeSingleSpriteWalkPose(opts) {
    const o = opts || {};
    const isMoving = Boolean(o.isMoving);
    const isRunning = Boolean(o.isRunning);
    const rawIntensity = Number.isFinite(o.intensity) ? clamp(o.intensity, 0, 1) : (isMoving ? 1 : 0);
    if (rawIntensity <= 0.001) {
      return {
        tiltRad: 0,
        hopY: 0,
        scaleX: 1,
        scaleY: 1,
        shadowScale: 1,
      };
    }
    const sc = Number.isFinite(o.scale) && o.scale > 0 ? o.scale : 1;
    const gait = Number.isFinite(o.gaitFrame) ? o.gaitFrame : 0;
    const theta = gait * Math.PI * 0.5; // 4 gait units = 1 full left-right cycle (2 footsteps)
    const sinT = Math.sin(theta);
    const lift = Math.abs(sinT); // 0 at foot landing, 1 at step apex
    const hopCurve = Math.pow(lift, 0.85);

    // 1. Waddle tilt: ~±5.8° walking, ~±7.6° running
    const waddleDeg = isRunning ? 7.6 : 5.8;
    const tiltRad = sinT * ((waddleDeg * Math.PI) / 180) * rawIntensity;

    // 2. Rhythmic vertical hop
    const runBobAmp = Number.isFinite(o.runBobAmp) ? Math.max(0, o.runBobAmp) : 0;
    const hopAmp = Math.max(runBobAmp, isRunning ? 7.6 : 5.6);
    const hopY = -hopCurve * hopAmp * sc * rawIntensity;

    // 3. Squash on landing (-1 at theta=0,π), stretch at apex (+1 at theta=π/2,3π/2)
    const ssWave = -Math.cos(theta * 2);
    const ssAmp = isRunning ? 0.065 : 0.048;
    const scaleY = 1 + ssWave * ssAmp * rawIntensity;
    const scaleX = 1 - ssWave * (ssAmp * 0.85) * rawIntensity;

    // 4. Contact shadow micro-shrinks with hop height
    const shadowScale = 1 - hopCurve * (isRunning ? 0.16 : 0.12) * rawIntensity;

    return {
      tiltRad,
      hopY,
      scaleX,
      scaleY,
      shadowScale,
    };
  }

  /**
   * Detect exact footstep landing crossing in [0, 4) gait phase (crossings at 0 and 2 = 2 steps/cycle).
   */
  function didCrossFootstepLanding(prevGait, nextGait) {
    if (!Number.isFinite(prevGait) || !Number.isFinite(nextGait)) return false;
    if (Math.abs(nextGait - prevGait) < 1e-6) return false;
    const prevHalf = Math.floor((((prevGait % 4) + 4) % 4) / 2);
    const nextHalf = Math.floor((((nextGait % 4) + 4) % 4) / 2);
    return prevHalf !== nextHalf;
  }

  /**
   * Draw a hand-painted Topic Sheep using the 2x4 sprite sheet (or sheep-rest.png when napping).
   * Row 0 = SE (mirror = SW), Row 1 = NE (mirror = NW). Pure drawImage, strict 60fps!
   */
  function drawTopicSheep(ctx, opts) {
    const {
      x, y, scale, dir, pose, gaitFrame, clock, phase,
      assets, nightAlpha, attentionCount, showClock,
      isSelected, isHovered, selectRingColor, topicKey, sheetKey: explicitSheetKey,
      walkBlend, isRunning,
    } = opts;

    const sc = scale || 1;
    const isRight = dir === "SE" || dir === "NE";
    const isBack = dir === "NE" || dir === "NW";
    const flipX = isRight ? 1 : -1;
    const isNight = (nightAlpha || 0) > 0.5;
    const skinCfg = assets && typeof assets.getSkinConfig === "function" ? assets.getSkinConfig() : null;
    const skinScene = skinCfg ? skinCfg.scene : null;
    const skinId = (assets && typeof assets.getSkinId === "function" ? assets.getSkinId() : null) || (skinCfg && skinCfg.id) || "pasture";
    const sheepSpec = (skinCfg && skinCfg.sheep) || null;
    const sheetLayout = (sheepSpec && sheepSpec.sheetLayout) || "quadruped";
    const isBipedal = sheetLayout === "bipedal-2x4";
    const isSingleSprite = sheetLayout === "single";

    const isMoving = pose === "walk" || pose === "trot";
    const isNap = pose === "nap";
    const isLie = pose === "lie";
    const isGraze = pose === "graze";
    const isAttn = pose === "attention";

    // Subtle natural breathing (±1.5%) when standing/resting, crisp stride when moving
    const breathScaleY = isMoving ? 1.0 : (1 + Math.sin(clock * 2.2 + (phase || 0)) * 0.015);
    const baseHeight = Number(sheepSpec && sheepSpec.baseHeight) || (isBipedal ? 124 : SHEEP_BASE_H);
    const drawSize = baseHeight * sc;
    const runBobAmp = Number(sheepSpec && sheepSpec.runBob) || (isBipedal ? 2.4 : 0);

    const singleWalkActive = isSingleSprite && !isNap && !isLie && !isGraze && !isAttn
      && (isMoving || (Number.isFinite(walkBlend) && walkBlend > 0.001));
    const singleWalk = singleWalkActive
      ? computeSingleSpriteWalkPose({
          gaitFrame,
          isMoving,
          isRunning: Boolean(isRunning),
          intensity: walkBlend,
          runBobAmp,
          scale: sc,
        })
      : null;

    // 1. Soft radial-gradient ground contact shadow beneath hooves/feet (strictly scaled by depthScale & hop height)
    const restShadowRx = Number(sheepSpec && sheepSpec.shadowRxRest) || (isBipedal ? 35 : 39);
    const walkShadowRx = Number(sheepSpec && sheepSpec.shadowRx) || (isBipedal ? 31 : 42);
    const shadowScale = singleWalk ? singleWalk.shadowScale : 1;
    const shadowRx = ((isNap || isLie || (isBipedal && isGraze)) ? restShadowRx : walkShadowRx) * sc * shadowScale;
    const shadowRy = (Number(sheepSpec && sheepSpec.shadowRy) || (isBipedal ? 10.5 : ((isNap || isLie) ? 12.5 : 14))) * sc * shadowScale;
    drawContactShadow(ctx, x, y - 3 * sc, shadowRx, shadowRy, nightAlpha);

    if (isSelected || isHovered) {
      drawHoverFocusRing(ctx, x, y - 2 * sc, shadowRx * 1.04, shadowRy * 1.08, isSelected ? (selectRingColor || "#37a368") : "rgba(255, 250, 224, 0.92)", clock);
    }

    const anchorYRatio = Number(sheepSpec && sheepSpec.anchorY) || (isBipedal ? 0.90 : 0.78);
    const restAnchorYRatio = Number(sheepSpec && sheepSpec.restAnchorY) || (isBipedal ? 0.79 : 0.78);
    const hitWRatio = Number(sheepSpec && sheepSpec.hitWidthRatio) || (isBipedal ? 0.78 : 0.88);
    const hitHRatio = Number(sheepSpec && sheepSpec.hitHeightRatio) || (isBipedal ? 0.90 : 0.84);
    const restHitHRatio = Number(sheepSpec && sheepSpec.restHitHeightRatio) || (isBipedal ? 0.80 : 0.84);

    let topY = y - drawSize * anchorYRatio;
    let hitW = drawSize * hitWRatio;
    let hitH = drawSize * hitHRatio;

    // Resolve multi-character cast sheetKey when skin defines sheep.characters
    const charInfo = (!explicitSheetKey && global.ColliePastureSprites && typeof global.ColliePastureSprites.resolveSkinSheepCharacter === "function")
      ? global.ColliePastureSprites.resolveSkinSheepCharacter(skinId, topicKey)
      : null;

    if (isSingleSprite && assets) {
      // Low-barrier DIY single-image sheep/character sprite (supports optional multi-character cast too!)
      const singleKey = explicitSheetKey || (charInfo && charInfo.sheetKey) || (sheepSpec && sheepSpec.sprite ? "sheep-single" : "sheep-sheet");
      const img = assets.getBakedImage(singleKey, "none", isNight) || assets.getBakedImage("sheep-graze", "none", isNight);
      if (img) {
        const iw = img.naturalWidth || img.width || 1;
        const ih = img.naturalHeight || img.height || 1;
        const sh = drawSize * ((isNap || isLie) ? 0.86 : 1.0);
        const sw = sh * (iw / ih);
        const bobY = singleWalk ? singleWalk.hopY : 0;
        const tilt = singleWalk
          ? singleWalk.tiltRad
          : (isGraze
              ? Math.sin(clock * 3.8 + (phase || 0)) * 0.03
              : (isAttn ? Math.sin(clock * 3.4 + (phase || 0)) * 0.024 : 0));
        const sx = singleWalk ? singleWalk.scaleX : 1;
        const sy = singleWalk ? (singleWalk.scaleY * (isMoving ? 1 : breathScaleY)) : breathScaleY;
        ctx.save();
        ctx.translate(x, y + bobY);
        ctx.scale(flipX, 1);
        if (tilt) ctx.rotate(tilt);
        ctx.scale(sx, sy);
        ctx.drawImage(img, -sw * 0.50, -sh * 0.92, sw, sh);
        ctx.restore();
        topY = y - sh * anchorYRatio;
        hitW = Math.max(sw * hitWRatio, drawSize * 0.56);
        hitH = sh * hitHRatio;
      }
    } else if (isBipedal && assets) {
      // Upright bipedal 2x4 character sprite sheets:
      // Row 0 Col 0..3 = SE front-right stand/4-frame walk; Row 1 Col 0..1 = NE back-right walk;
      // Row 1 Col 2 = sitting/resting awake; Row 1 Col 3 = napping/sleeping eyes shut.
      const sheetKey = explicitSheetKey || (charInfo && charInfo.sheetKey) || "sheep-sheet";
      const sheet = assets.getBakedImage(sheetKey, "none", isNight) || assets.getBakedImage("sheep-sheet", "none", isNight);
      if (sheet) {
        let row = 0;
        let col = 0;
        let tilt = 0;
        let bobY = 0;
        if (isNap) {
          row = 1;
          col = 3;
        } else if (isLie || isGraze) {
          row = 1;
          col = 2;
          tilt = isGraze
            ? Math.sin(clock * 3.8 + (phase || 0)) * 0.024
            : Math.sin(clock * 1.6 + (phase || 0)) * 0.012;
        } else if (isMoving) {
          if (isBack) {
            row = 1;
            col = (((Math.floor(gaitFrame || 0) % 2) + 2) % 2);
          } else {
            row = 0;
            col = (((Math.floor(gaitFrame || 0) % 4) + 4) % 4);
          }
          bobY = -Math.abs(Math.sin((gaitFrame || 0) * Math.PI * 0.5)) * runBobAmp * sc;
        } else {
          row = 0;
          col = 0;
          if (isAttn) tilt = Math.sin(clock * 3.4 + (phase || 0)) * 0.022;
        }
        const sx = col * SHEET_CELL;
        const sy = row * SHEET_CELL;
        ctx.save();
        ctx.translate(x, y + bobY);
        ctx.scale(flipX, breathScaleY);
        if (tilt) ctx.rotate(tilt);
        ctx.drawImage(
          sheet,
          sx, sy, SHEET_CELL, SHEET_CELL,
          -drawSize * SHEET_ANCHOR_X,
          -drawSize * SHEET_ANCHOR_Y,
          drawSize,
          drawSize
        );
        ctx.restore();
        topY = y - drawSize * ((isNap || isLie || isGraze) ? restAnchorYRatio : anchorYRatio);
        hitW = drawSize * hitWRatio;
        hitH = drawSize * ((isNap || isLie || isGraze) ? restHitHRatio : hitHRatio);
      }
    } else if (isNap && assets) {
      // Curled-up eyes-closed sleeping sheep sprite (scheduled timers): physical body width ~90px*sc
      const restImg = assets.getBakedImage("sheep-rest", "none", isNight);
      if (restImg) {
        const iw = restImg.naturalWidth || restImg.width || 1;
        const ih = restImg.naturalHeight || restImg.height || 1;
        const rw = 92 * sc;
        const rh = rw * (ih / iw);
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(flipX, breathScaleY);
        ctx.drawImage(restImg, -rw * 0.48, -rh * 0.88, rw, rh);
        ctx.restore();
        topY = y - rh * 0.86;
        hitW = rw;
        hitH = rh;
      }
    } else if (isLie && assets) {
      // Head-up eyes-open relaxed lying sheep sprite (completed idle topics): physical body width ~93px*sc
      const lieImg = assets.getBakedImage("sheep-lie", "none", isNight) || assets.getBakedImage("sheep-rest", "none", isNight);
      if (lieImg) {
        const iw = lieImg.naturalWidth || lieImg.width || 1;
        const ih = lieImg.naturalHeight || lieImg.height || 1;
        const lw = 95 * sc;
        const lh = lw * (ih / iw);
        const gentleSway = Math.sin(clock * 1.6 + (phase || 0)) * 0.010;
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(flipX, breathScaleY);
        if (gentleSway) ctx.rotate(gentleSway);
        ctx.drawImage(lieImg, -lw * 0.48, -lh * 0.90, lw, lh);
        ctx.restore();
        topY = y - lh * 0.88;
        hitW = lw;
        hitH = lh;
      }
    } else if (isGraze && assets) {
      // Normalized head-down grazing sheep sprite: physical body width ~93px*sc (matches sheep-sheet!)
      const grazeImg = assets.getBakedImage("sheep-graze", "none", isNight);
      if (grazeImg) {
        const iw = grazeImg.naturalWidth || grazeImg.width || 1;
        const ih = grazeImg.naturalHeight || grazeImg.height || 1;
        const gw = 95 * sc;
        const gh = gw * (ih / iw);
        const nibbleTilt = Math.sin(clock * 4.5 + (phase || 0)) * 0.022 + 0.012;
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(flipX, breathScaleY);
        ctx.rotate(nibbleTilt);
        ctx.drawImage(grazeImg, -gw * 0.50, -gh * 0.90, gw, gh);
        ctx.restore();
        topY = y - gh * 0.88;
        hitW = gw * 0.94;
        hitH = gh * 0.94;
      }
    } else if (assets) {
      // 2x4 hand-painted sprite sheet: Row 0 = SE/SW, Row 1 = NE/NW, Col 0..3 = 4-frame walk cycle
      // Unified black-faced Ghibli sheep breed across walking, grazing, standing & attention!
      const sheet = assets.getBakedImage("sheep-sheet", "none", isNight);
      if (sheet) {
        const row = isBack ? 1 : 0;
        const col = isMoving ? (((Math.floor(gaitFrame || 0) % 4) + 4) % 4) : 0;
        const sx = col * SHEET_CELL;
        const sy = row * SHEET_CELL;
        // Stationary idle grazing: gentle rhythmic chew nod with occasional calm head-lift look-around
        let grazeNod = 0;
        if (isGraze) {
          const liftCycle = Math.sin(clock * 0.48 + (phase || 0));
          grazeNod = liftCycle > 0.68
            ? -0.018 * ((liftCycle - 0.68) / 0.32)
            : (0.048 + Math.sin(clock * 4.4 + (phase || 0)) * 0.022);
        } else if (isAttn) {
          grazeNod = Math.sin(clock * 3.4 + (phase || 0)) * 0.018;
        }
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(flipX, breathScaleY);
        if (grazeNod) ctx.rotate(grazeNod);
        ctx.drawImage(
          sheet,
          sx, sy, SHEET_CELL, SHEET_CELL,
          -drawSize * SHEET_ANCHOR_X,
          -drawSize * SHEET_ANCHOR_Y,
          drawSize,
          drawSize
        );
        ctx.restore();
        topY = y - drawSize * 0.78;
        hitW = drawSize * 0.88;
        hitH = drawSize * 0.84;
      }
    }

    // State-specific props (mini alarm clock for windmill scheduled topics; pending attention uses the pill/head corner `!` badge)
    if (isNap && showClock) {
      drawMiniAlarmClock(ctx, x + flipX * 26 * sc, y - 48 * sc, sc, clock, skinScene);
    }

    return { topY, width: hitW, height: hitH };
  }

  /**
   * Draw hand-painted Router Pet (Border Collie / Husky / offscreen-baked coats) using 2x4 sprite sheets.
   * Row 0 = SE (mirror = SW), Row 1 = NE (mirror = NW). Pure GPU drawImage, strict 60fps!
   */
  function drawRouterPet(ctx, opts) {
    const {
      x, y, scale, dir, pose, gaitFrame, clock, coatId,
      assets, nightAlpha, isSelected, isHovered, selectRingColor, variantId,
      walkBlend, isRunning,
    } = opts;

    const sc = scale || 1;
    const isRight = dir === "SE" || dir === "NE";
    const isBack = dir === "NE" || dir === "NW";
    const flipX = isRight ? 1 : -1;
    const isNight = (nightAlpha || 0) > 0.5;

    const isRun = pose === "run";
    const isSleep = pose === "sleep";
    const skinId = (assets && typeof assets.getSkinId === "function" ? assets.getSkinId() : null) || undefined;
    const skinCfg = assets && typeof assets.getSkinConfig === "function" ? assets.getSkinConfig() : null;
    const petSpec = (skinCfg && skinCfg.pet) || null;
    const resolvedSpec = (global.ColliePastureSprites && typeof global.ColliePastureSprites.resolvePetRenderSpec === "function" && skinId)
      ? global.ColliePastureSprites.resolvePetRenderSpec(skinId, pose, variantId)
      : null;
    const activeVariant = resolvedSpec ? resolvedSpec.variant : null;
    const petLayout = (resolvedSpec && resolvedSpec.sheetLayout) || (petSpec && petSpec.sheetLayout) || "sheet-2x4";
    const singleSpriteKey = resolvedSpec && resolvedSpec.spriteKey
      ? resolvedSpec.spriteKey
      : (petLayout === "single" && petSpec && petSpec.sprite ? "pet-single" : null);
    const fallbackSingleKey = (resolvedSpec && resolvedSpec.fallbackSpriteKey) || "pet-single";
    const isSinglePet = petLayout === "single" && Boolean(singleSpriteKey);
    const baseHeight = Number((resolvedSpec && resolvedSpec.baseHeight) || (petSpec && petSpec.baseHeight)) || PET_BASE_H;
    const sleepHeight = Number((resolvedSpec && resolvedSpec.sleepHeight) || (petSpec && petSpec.sleepHeight)) || 74;
    const anchorYRatio = Number((resolvedSpec && resolvedSpec.anchorY) || (petSpec && petSpec.anchorY)) || 0.82;
    const hitWRatio = Number((resolvedSpec && resolvedSpec.hitWidthRatio) || (petSpec && petSpec.hitWidthRatio)) || 0.92;
    const hitHRatio = Number((resolvedSpec && resolvedSpec.hitHeightRatio) || (petSpec && petSpec.hitHeightRatio)) || 0.86;
    const runBobAmp = Number((resolvedSpec ? resolvedSpec.runBob : (petSpec && petSpec.runBob))) || 0;

    const breathScaleY = isRun ? 1.0 : (1 + Math.sin(clock * 2.4) * 0.015);
    const drawSize = baseHeight * sc;

    const singlePetWalkActive = isSinglePet && !isSleep
      && (isRun || (Number.isFinite(walkBlend) && walkBlend > 0.001));
    const singlePetWalk = singlePetWalkActive
      ? computeSingleSpriteWalkPose({
          gaitFrame,
          isMoving: isRun,
          isRunning: isRunning !== undefined ? Boolean(isRunning) : isRun,
          intensity: walkBlend,
          runBobAmp,
          scale: sc,
        })
      : null;

    // 1. Soft radial-gradient ground contact shadow beneath paws (zero hard black disc!)
    const shadowScale = singlePetWalk ? singlePetWalk.shadowScale : 1;
    const shadowRx = (isSleep
      ? (Number((resolvedSpec && resolvedSpec.shadowRxSleep) || (petSpec && petSpec.shadowRxSleep)) || 48)
      : (Number((resolvedSpec && resolvedSpec.shadowRx) || (petSpec && petSpec.shadowRx)) || 52)) * sc * shadowScale;
    const shadowRy = (isSleep
      ? (Number((resolvedSpec && resolvedSpec.shadowRySleep) || (petSpec && petSpec.shadowRySleep)) || 15)
      : (Number((resolvedSpec && resolvedSpec.shadowRy) || (petSpec && petSpec.shadowRy)) || 16)) * sc * shadowScale;
    drawContactShadow(ctx, x, y - 3 * sc, shadowRx, shadowRy, nightAlpha);

    if (isSelected || isHovered) {
      drawHoverFocusRing(ctx, x, y - 2 * sc, shadowRx * 1.04, shadowRy * 1.08, isSelected ? (selectRingColor || "#37a368") : "rgba(255, 250, 224, 0.92)", clock);
    }

    let topY = y - drawSize * anchorYRatio;
    let hitW = drawSize * hitWRatio;
    let hitH = drawSize * hitHRatio;

    if (isSinglePet && assets) {
      // Bespoke single-sprite pet variants (e.g. shanshui crane/swordsman/angler/panda) render in their own hand-painted palette
      // without inheriting dog-coat hue/sepia filters from pasture or peer defaults.
      const singleFilter = activeVariant
        ? "none"
        : (global.ColliePastureSprites ? global.ColliePastureSprites.getCoatConfig(coatId, skinId).filter : "none");
      const img = assets.getBakedImage(singleSpriteKey, singleFilter, isNight)
        || (fallbackSingleKey && fallbackSingleKey !== singleSpriteKey ? assets.getBakedImage(fallbackSingleKey, singleFilter, isNight) : null)
        || (singleSpriteKey !== "pet-single" ? assets.getBakedImage("pet-single", singleFilter, isNight) : null);
      if (img) {
        const iw = img.naturalWidth || img.width || 1;
        const ih = img.naturalHeight || img.height || 1;
        const hasDedicatedSleep = Boolean(isSleep && activeVariant && activeVariant.sleepSheetKey && singleSpriteKey === activeVariant.sleepSheetKey);
        const sh = (isSleep ? (hasDedicatedSleep ? sleepHeight : baseHeight * 0.88) : baseHeight) * sc;
        const sw = sh * (iw / ih);
        const runBob = singlePetWalk ? singlePetWalk.hopY : 0;
        const runTilt = singlePetWalk ? singlePetWalk.tiltRad : 0;
        const sx = singlePetWalk ? singlePetWalk.scaleX : 1;
        const sy = singlePetWalk ? (singlePetWalk.scaleY * (isRun ? 1 : breathScaleY)) : breathScaleY;
        ctx.save();
        ctx.translate(x, y + runBob);
        ctx.scale(flipX, 1);
        if (runTilt) ctx.rotate(runTilt);
        ctx.scale(sx, sy);
        ctx.drawImage(img, -sw * 0.50, -sh * 0.92, sw, sh);
        ctx.restore();
        return { topY: y - sh * anchorYRatio, width: Math.max(sw * hitWRatio, drawSize * 0.6), height: sh * hitHRatio };
      }
    }

    if (isSleep && assets) {
      const coatCfg = global.ColliePastureSprites ? global.ColliePastureSprites.getCoatConfig(coatId, skinId) : { filter: "none" };
      const sleepKey = (activeVariant && activeVariant.sleepSheetKey) ? activeVariant.sleepSheetKey : "collie-sleep";
      const sleepImg = assets.getBakedImage(sleepKey, coatCfg.filter, isNight)
        || (sleepKey !== "collie-sleep" ? assets.getBakedImage("collie-sleep", coatCfg.filter, isNight) : null);
      if (sleepImg) {
        const iw = sleepImg.naturalWidth || sleepImg.width || 1;
        const ih = sleepImg.naturalHeight || sleepImg.height || 1;
        const sh = sleepHeight * sc;
        const sw = sh * (iw / ih);
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(flipX, breathScaleY);
        ctx.drawImage(sleepImg, -sw * 0.50, -sh * 0.88, sw, sh);
        ctx.restore();
        return { topY: y - sh * 0.84, width: sw, height: sh };
      }
    }

    if (assets) {
      let sheet = null;
      if (activeVariant && activeVariant.sheetKey && petLayout === "sheet-2x4") {
        const coatCfg = global.ColliePastureSprites ? global.ColliePastureSprites.getCoatConfig(coatId, skinId) : { filter: "none" };
        sheet = assets.getBakedImage(activeVariant.sheetKey, coatCfg.filter, isNight);
      }
      if (!sheet) {
        const res = assets.getPetSheet(coatId, isNight);
        sheet = res ? res.sheet : null;
      }
      if (sheet) {
        const row = isBack ? 1 : 0;
        const col = isRun ? (((Math.floor(gaitFrame || 0) % 4) + 4) % 4) : 0;
        const sx = col * SHEET_CELL;
        const sy = row * SHEET_CELL;
        const runBob = (runBobAmp > 0 && isRun) ? (-Math.abs(Math.sin((gaitFrame || 0) * Math.PI * 0.5)) * runBobAmp * sc) : 0;
        ctx.save();
        ctx.translate(x, y + runBob);
        ctx.scale(flipX, breathScaleY);
        ctx.drawImage(
          sheet,
          sx, sy, SHEET_CELL, SHEET_CELL,
          -drawSize * SHEET_ANCHOR_X,
          -drawSize * SHEET_ANCHOR_Y,
          drawSize,
          drawSize
        );
        ctx.restore();
        topY = y - drawSize * anchorYRatio;
        hitW = drawSize * hitWRatio;
        hitH = drawSize * hitHRatio;
      }
    }

    return { topY, width: hitW, height: hitH };
  }

  // Backward-compatible map for coat lookup tests
  const PET_COATS = Object.freeze({
    "border-collie": { sheetKey: "collie-sheet" },
    classic: { sheetKey: "collie-sheet" },
    husky: { sheetKey: "husky-sheet" },
    shiba: { sheetKey: "husky-sheet" },
    "russian-blue": { sheetKey: "husky-sheet" },
    ragdoll: { sheetKey: "collie-sheet" },
    "black-cat": { sheetKey: "collie-sheet" },
  });

  /**
   * Pure Whistle Rally state helpers (3.5s gather around Collie -> playful bubbles -> natural disperse).
   */
  function createWhistleRally(originX, originY, durationSec) {
    return {
      active: true,
      originX: Number(originX || 960),
      originY: Number(originY || 660),
      duration: Number(durationSec || 3.5),
      elapsed: 0,
      remaining: Number(durationSec || 3.5),
    };
  }

  function stepWhistleRally(rally, dt) {
    if (!rally || !rally.active) return rally;
    const stepDt = Math.max(0, Number(dt || 0));
    rally.elapsed += stepDt;
    rally.remaining = Math.max(0, rally.duration - rally.elapsed);
    if (rally.remaining <= 0) {
      rally.active = false;
    }
    return rally;
  }

  const MAX_ECO_PARTICLES = 40;
  const ECO_KINDS = Object.freeze(new Set(["butterfly", "dandelion", "gold-dust", "mist", "rain", "ripple", "firefly", "snow", "leaf"]));

  const WEATHER_ECO_SPECS = Object.freeze({
    clear:        { maxEco: 12, butterflies: 3, dandelions: 7 },
    dawn:         { maxEco: 12, goldDust: 10 },
    golden:       { maxEco: 16, goldDust: 14 },
    cloudy:       { maxEco: 10, dandelions: 5, mist: 4 },
    overcast:     { maxEco: 10, mist: 8 },
    rain:         { maxEco: 34, rain: 24, ripples: 8, shelterBias: true },
    thunderstorm: { maxEco: 38, rain: 28, ripples: 9, shelterBias: true },
    snow:         { maxEco: 36, snow: 34 },
    fog:          { maxEco: 16, mist: 14 },
    night:        { maxEco: 14, fireflies: 11, lanternGlow: true },
  });

  function getWeatherEcoSpec(resolvedPreset) {
    return WEATHER_ECO_SPECS[resolvedPreset] || WEATHER_ECO_SPECS.clear;
  }

  function countEcoParticles(pool) {
    if (!Array.isArray(pool)) return 0;
    let total = 0;
    for (let i = 0; i < pool.length; i++) {
      if (pool[i].active && ECO_KINDS.has(pool[i].kind)) total++;
    }
    return total;
  }

  function computeRallyPoint(sheepX, sheepY, originX, originY, minDist, obstacles) {
    const dx = originX - sheepX;
    const dy = originY - sheepY;
    const dist = Math.hypot(dx, dy);
    const keep = minDist ?? 116;
    let rx = sheepX;
    let ry = sheepY;
    if (dist > keep) {
      const travel = Math.min(dist - keep, dist * 0.54);
      rx = sheepX + (dx / dist) * travel;
      ry = sheepY + (dy / dist) * travel;
    }
    // Gently steer rally targets clear of mailbox / landmark label zones so bubbles never collide with plaques
    if (Array.isArray(obstacles)) {
      for (const ob of obstacles) {
        const odx = rx - ob.x;
        const ody = ry - ob.y;
        const orx = ob.rx || 105;
        const ory = ob.ry || 72;
        const nd = Math.hypot(odx / orx, ody / ory);
        if (nd < 1.0) {
          const ang = nd > 0.01 ? Math.atan2(ody / ory, odx / orx) : 0.7;
          rx = ob.x + Math.cos(ang) * (orx + 12);
          ry = ob.y + Math.sin(ang) * (ory + 10);
        }
      }
    }
    return { x: rx, y: ry };
  }

  /**
   * Draw a delicate hand-painted butterfly (warm yellow or creamy white twin wings fluttering).
   */
  function drawButterflyGlyph(ctx, x, y, size, color, wingPhase, alpha) {
    const flap = 0.28 + 0.72 * Math.abs(Math.sin(wingPhase || 0));
    const s = size || 6.5;
    ctx.save();
    ctx.translate(x, y);
    ctx.globalAlpha = clamp(alpha, 0, 1);
    // Left & right upper/lower wings
    ctx.fillStyle = color || "#f9d668";
    ctx.strokeStyle = "rgba(88, 66, 36, 0.42)";
    ctx.lineWidth = 0.8;
    // Right wing
    ctx.beginPath();
    ctx.ellipse(s * 0.45 * flap, -s * 0.22, s * 0.65 * flap, s * 0.44, -0.35, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(s * 0.32 * flap, s * 0.26, s * 0.42 * flap, s * 0.32, 0.35, 0, Math.PI * 2);
    ctx.fill();
    // Left wing
    ctx.beginPath();
    ctx.ellipse(-s * 0.45 * flap, -s * 0.22, s * 0.65 * flap, s * 0.44, 0.35, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(-s * 0.32 * flap, s * 0.26, s * 0.42 * flap, s * 0.32, -0.35, 0, Math.PI * 2);
    ctx.fill();
    // Tiny body
    ctx.fillStyle = "rgba(72, 54, 34, 0.75)";
    ctx.beginPath();
    ctx.ellipse(0, 0.5, 1.1, s * 0.46, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function getWhistleBubbleText(state, skinId, seed) {
    const SpritesMod = global.ColliePastureSprites;
    const resolvedSkin = (skinId && SpritesMod && typeof SpritesMod.resolveSkinId === "function")
      ? SpritesMod.resolveSkinId(skinId)
      : (skinId || "pasture");
    if (resolvedSkin !== "pasture" && SpritesMod && typeof SpritesMod.getSkinBubble === "function") {
      if (state === "attention") return SpritesMod.getSkinBubble(resolvedSkin, "attention", { seed });
      if (state === "working") return SpritesMod.getSkinBubble(resolvedSkin, "working", { seed });
      if (state === "scheduled") return SpritesMod.getSkinBubble(resolvedSkin, "rest", { seed });
      return SpritesMod.getSkinBubble(resolvedSkin, "idle", { seed });
    }
    if (state === "attention") return "等你拍板!";
    if (state === "working") return "忙着呢";
    if (state === "scheduled") return "定好闹钟啦";
    return "咩~";
  }

  function getPettingReaction(kind, coatId, skinId, seed) {
    const SpritesMod = global.ColliePastureSprites;
    const resolvedSkin = (skinId && SpritesMod && typeof SpritesMod.resolveSkinId === "function")
      ? SpritesMod.resolveSkinId(skinId)
      : (skinId || "pasture");
    if (resolvedSkin !== "pasture" && SpritesMod && typeof SpritesMod.getSkinBubble === "function") {
      if (kind === "collie") {
        return { bubble: SpritesMod.getSkinBubble(resolvedSkin, "hero", { seed }), hearts: 3, hopHeight: 16 };
      }
      return { bubble: SpritesMod.getSkinBubble(resolvedSkin, "poke", { seed }), hearts: 3, hopHeight: 14 };
    }
    if (kind === "collie") {
      if (coatId === "husky") return { bubble: "嗷呜~", hearts: 3, hopHeight: 16 };
      if (coatId === "russian-blue" || coatId === "ragdoll" || coatId === "black-cat") {
        return { bubble: "喵呜~", hearts: 3, hopHeight: 15 };
      }
      return { bubble: "汪！随时待命", hearts: 3, hopHeight: 16 };
    }
    return { bubble: "咩~", hearts: 3, hopHeight: 14 };
  }

  /**
   * Spawn warm heart particles into a fixed object pool (0 GC allocation).
   */
  function spawnHeartParticles(pool, x, y, count) {
    if (!Array.isArray(pool)) return 0;
    const target = Math.max(1, Math.min(4, Number(count || 3)));
    const colors = ["#f27970", "#f4978e", "#f6bd60"];
    let spawned = 0;
    for (let i = 0; i < pool.length && spawned < target; i++) {
      const p = pool[i];
      if (!p.active) {
        const spread = (spawned - (target - 1) / 2) * 18;
        p.active = true;
        p.kind = "heart";
        p.x = x + spread;
        p.y = y - spawned * 4;
        p.vx = spread * 0.45;
        p.vy = -34 - spawned * 7;
        p.life = 0;
        p.maxLife = 1.05 + spawned * 0.16;
        p.r = 6.5 - spawned * 0.5;
        p.phase = spawned * 1.4;
        p.color = colors[spawned % colors.length];
        spawned++;
      }
    }
    return spawned;
  }

  /**
   * Draw a crisp soft heart glyph (used for petting easter-egg particles).
   */
  function drawHeartGlyph(ctx, x, y, size, color, alpha) {
    const s = size || 6;
    ctx.save();
    ctx.translate(x, y);
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.fillStyle = color || "#f27970";
    ctx.beginPath();
    ctx.moveTo(0, s * 0.35);
    ctx.bezierCurveTo(-s * 0.5, -s * 0.25, -s * 1.15, s * 0.15, 0, s * 1.05);
    ctx.bezierCurveTo(s * 1.15, s * 0.15, s * 0.5, -s * 0.25, 0, s * 0.35);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  /**
   * Draw a subtle grounded hover focus halo under any entity or building landmark.
   */
  function drawHoverFocusRing(ctx, x, y, rx, ry, accentColor, pulsePhase) {
    const pulse = 0.72 + 0.28 * Math.sin((pulsePhase || 0) * 4.2);
    ctx.save();
    const baseAlpha = Number.isFinite(ctx.globalAlpha) ? ctx.globalAlpha : 1;
    // Outer soft luminous halo
    ctx.strokeStyle = accentColor || "rgba(255, 248, 220, 0.75)";
    ctx.globalAlpha = clamp(baseAlpha * 0.36 * pulse, 0, 1);
    ctx.lineWidth = 5.5;
    ctx.beginPath();
    ctx.ellipse(x, y, rx * 1.08, ry * 1.10, 0, 0, Math.PI * 2);
    ctx.stroke();
    // Crisp inner focus ring
    ctx.globalAlpha = clamp(baseAlpha * 0.88, 0, 1);
    ctx.lineWidth = 1.9;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  /**
   * Compute non-overlapping semicircular fan rally positions around Collie so gathered sheep never pile up
   * and stay cleanly clear of mailbox & building landmark plaques.
   */
  function computeRallyFanTargets(sheepList, originX, originY, obstacles) {
    const list = Array.isArray(sheepList) ? sheepList : [];
    const n = list.length;
    if (!n) return new Map();
    const out = new Map();
    // Sort by current angle from Collie to minimize path crossings
    const indexed = list.map((s) => ({
      key: s.key,
      x: s.x,
      y: s.y,
      ang: Math.atan2(s.y - originY, s.x - originX),
    })).sort((a, b) => a.ang - b.ang);

    const obs = Array.isArray(obstacles) ? obstacles : [];
    const placed = [];
    for (let i = 0; i < n; i++) {
      const item = indexed[i];
      // Spread nicely on a wide fan ring (radius 185..250px, wider X than Y for 2.5D perspective)
      const frac = n === 1 ? 0.5 : i / (n - 1);
      const baseAng = -Math.PI * 0.85 + frac * Math.PI * 1.70;
      const ringStep = (i % 2 === 0) ? 1.0 : 1.24;
      let rx = originX + Math.cos(baseAng) * 205 * ringStep;
      let ry = originY + Math.sin(baseAng) * 112 * ringStep;

      // Push clear of obstacles (mailbox, landmarks)
      for (let pass = 0; pass < 3; pass++) {
        for (const ob of obs) {
          const odx = rx - ob.x;
          const ody = ry - ob.y;
          const orx = ob.rx || 120;
          const ory = ob.ry || 76;
          const nd = Math.hypot(odx / orx, ody / ory);
          if (nd < 1.0) {
            const ang = nd > 0.01 ? Math.atan2(ody / ory, odx / orx) : baseAng;
            rx = ob.x + Math.cos(ang) * (orx + 18);
            ry = ob.y + Math.sin(ang) * (ory + 14);
          }
        }
        // Keep >= 190px horizontal / 92px vertical from already-placed fan targets
        for (const p of placed) {
          const dx = rx - p.x;
          const dy = ry - p.y;
          const nd = Math.hypot(dx / 192, dy / 92);
          if (nd < 1.0) {
            const ang = nd > 0.01 ? Math.atan2(dy / 92, dx / 192) : (i * 1.1);
            rx = p.x + Math.cos(ang) * 198;
            ry = p.y + Math.sin(ang) * 96;
          }
        }
        const LayoutMod = global.ColliePastureLayout;
        if (LayoutMod && typeof LayoutMod.resolveCollision === "function") {
          const safe = LayoutMod.resolveCollision(rx, ry, 34);
          rx = safe.x;
          ry = safe.y;
        } else {
          rx = clamp(rx, 140, 2644);
          ry = clamp(ry, 640, 1470);
        }
      }
      placed.push({ x: rx, y: ry });
      out.set(item.key, { x: Math.round(rx * 10) / 10, y: Math.round(ry * 10) / 10 });
    }
    return out;
  }

  /**
   * Bounded, priority-aware anti-overlap label resolver:
   * - Never drifts a label more than 26px vertically or 46px horizontally from its host sheep (zero totem-pole stacks!)
   * - Higher-priority pills (hovered/selected/working/attention/unread/collie) claim prime positions first
   * - Lower-priority crowded pills that cannot fit locally retreat gracefully (`hidden = true`) so renderer shows a neat status dot (hover reveals full pill!)
   */
  const LABEL_LOCAL_OFFSETS = Object.freeze([
    [0, 0],
    [0, -16],
    [-36, 0],
    [36, 0],
    [-36, -18],
    [36, -18],
    [0, -28],
    [-54, -12],
    [54, -12],
  ]);

  function resolveLabelRects(rects, fixedObstacles) {
    const n = rects.length;
    if (n === 0) return rects;
    const obs = Array.isArray(fixedObstacles) ? fixedObstacles : null;
    const obsLen = obs ? obs.length : 0;
    const padX = 6;
    const padY = 6;
    const hits = (ax, ay, aw, ah, b) => !(
      ax + aw + padX <= b.x ||
      ax >= b.x + b.w + padX ||
      ay + ah + padY <= b.y ||
      ay >= b.y + b.h + padY
    );

    // Sort by descending priority first, then foreground (larger y) first
    const order = rects.slice().sort((a, b) => {
      const dp = Number(b.priority ?? 50) - Number(a.priority ?? 50);
      if (dp !== 0) return dp;
      return b.y - a.y;
    });

    const placed = [];
    for (let i = 0; i < order.length; i++) {
      const r = order[i];
      const baseX = Number.isFinite(r.origX) ? r.origX : r.x;
      const baseY = Number.isFinite(r.origY) ? r.origY : r.y;
      const prio = Number(r.priority ?? 50);
      let found = false;

      for (let oi = 0; oi < LABEL_LOCAL_OFFSETS.length; oi++) {
        const cx = baseX + LABEL_LOCAL_OFFSETS[oi][0];
        const cy = baseY + LABEL_LOCAL_OFFSETS[oi][1];
        let collided = false;
        for (let k = 0; k < obsLen; k++) {
          if (hits(cx, cy, r.w, r.h, obs[k])) { collided = true; break; }
        }
        if (!collided) {
          for (let j = 0; j < placed.length; j++) {
            if (hits(cx, cy, r.w, r.h, placed[j])) { collided = true; break; }
          }
        }
        if (!collided) {
          r.x = cx;
          r.y = cy;
          r.hidden = false;
          r.offsetDist = Math.hypot(cx - baseX, cy - baseY);
          placed.push(r);
          found = true;
          break;
        }
      }

      if (!found) {
        if (prio >= 80) {
          // Critical pills (hovered/selected/working/attention/unread/collie) always remain visible right over their host
          r.x = baseX;
          r.y = baseY;
          r.hidden = false;
          r.offsetDist = 0;
          placed.push(r);
        } else {
          // Crowded lower-priority pill retreats cleanly into a status dot (hover immediately elevates to priority 100!)
          r.x = baseX;
          r.y = baseY;
          r.hidden = true;
          r.offsetDist = 0;
        }
      }
    }
    return rects;
  }

  /**
   * Pure round-robin state inspection helper for HUD state pills ("working" | "scheduled" | "attention") & Tab key.
   */
  function pickNextTopicForState(topics, stateKey, cursor) {
    const list = Array.isArray(topics) ? topics : [];
    const matched = list.filter((t) => {
      if (!t) return false;
      if (stateKey === "attention") return t.state === "attention" || Number(t.attentionTotal || 0) > 0;
      if (stateKey === "working") return t.state === "working" || Number(t.workingCount || 0) > 0;
      if (stateKey === "scheduled") return t.state === "scheduled" || Boolean(t.hasWaitingTimer);
      return true;
    });
    if (!matched.length) return { topic: null, nextCursor: 0, total: 0 };
    const idx = ((Number(cursor || 0) % matched.length) + matched.length) % matched.length;
    return {
      topic: matched[idx],
      nextCursor: (idx + 1) % matched.length,
      total: matched.length,
      index: idx,
    };
  }

  /**
   * Detect topics that just transitioned from "working" -> "idle"/completed (or archived) to trigger celebration!
   */
  function detectCompletedTopics(prevStateMap, nextTopics) {
    const completed = [];
    if (!(prevStateMap instanceof Map) || !Array.isArray(nextTopics)) return completed;
    for (const tp of nextTopics) {
      if (!tp || !tp.key) continue;
      const prev = prevStateMap.get(tp.key);
      if (!prev) continue;
      // NEVER celebrate or baa when a topic transitions to attention / has pending decisions!
      const isAttention = tp.state === "attention"
        || Number(tp.attentionTotal || 0) > 0
        || (Array.isArray(tp.attentionCards) && tp.attentionCards.length > 0);
      if (isAttention) continue;
      const finishedWork = prev.state === "working" && tp.state === "idle";
      const newDoneReport = prev.state === "working" && tp.state !== "working";
      if (finishedWork || newDoneReport) {
        completed.push(tp.key);
      }
    }
    return completed;
  }

  /**
   * Detect topics that just entered "working" state so Collie can sprint over & nudge them to start!
   */
  function detectStartedWorkingTopics(prevStateMap, nextTopics) {
    const started = [];
    if (!(prevStateMap instanceof Map) || !Array.isArray(nextTopics)) return started;
    for (const tp of nextTopics) {
      if (!tp || !tp.key) continue;
      const prev = prevStateMap.get(tp.key);
      if (prev && prev.state !== "working" && tp.state === "working") {
        started.push(tp.key);
      }
    }
    return started;
  }

  /**
   * Pure 3-tier priority target resolver for Collie ↔ Sheep live business choreography:
   * Priority: routerBusy (1) > brief start/complete/new-attention interaction (2) > idle patrol/home (3).
   * Unhandled attention topics NEVER permanently leash Collie (brief ~7s alert visit, then Collie resumes normal routine).
   */
  function pickCollieBehaviorTarget({ sheepNodes, routerBusyTopicKey, briefEvent, routerStatus, isSleeping, nowMs }) {
    if (isSleeping) {
      return { mode: "sleep", topicKey: null, speed: 78, gaitMul: 6.2 };
    }
    const nodes = Array.isArray(sheepNodes) ? sheepNodes : [];
    const now = Number(nowMs || 0);

    // 1. routerBusy (topic currently processed by Router OR user just sent a message to it)
    const busyNode = nodes.find((sn) => sn.topic && sn.topic.routerBusy)
      || (routerBusyTopicKey ? nodes.find((sn) => sn.key === routerBusyTopicKey) : null);
    if (busyNode) {
      return { mode: "router", topicKey: busyNode.key, speed: 195, gaitMul: 9.2 };
    }

    // 2. Brief time-bounded interaction (start / complete / newly arrived attention reminder)
    if (briefEvent && (!briefEvent.until || now < briefEvent.until)) {
      const mode = briefEvent.kind === "complete"
        ? "complete"
        : briefEvent.kind === "attention"
          ? "attention"
          : "start";
      return {
        mode,
        topicKey: briefEvent.topicKey || null,
        x: briefEvent.x,
        y: briefEvent.y,
        speed: mode === "attention" ? 165 : 178,
        gaitMul: mode === "attention" ? 8.2 : 8.6,
      };
    }

    // 3. Free patrol when working sheep exist (or router active), otherwise calm rest at home
    const workingNodes = nodes.filter((sn) => sn.state === "working");
    if (workingNodes.length > 0 || routerStatus === "working") {
      return { mode: "patrol", topicKey: null, speed: 68, gaitMul: 5.8 };
    }
    return { mode: "home", topicKey: null, speed: 68, gaitMul: 5.8 };
  }

  /**
   * Smooth damped Collie following controller with velocity matching, moving hysteresis & speed-proportional gait.
   * Eliminates start/stop 6px jitter when escorting a moving working sheep.
   */
  function stepCollieFollow(collie, opts) {
    const dt = Math.max(0.001, Math.min(0.1, Number(opts.dt || 0.016)));
    const tx = Number(opts.targetX ?? collie.x);
    const ty = Number(opts.targetY ?? collie.y);
    const tvx = Number(opts.targetVx || 0);
    const tvy = Number(opts.targetVy || 0);
    const maxSpeed = Number(opts.maxSpeed || 120);
    const resolveFn = typeof opts.resolveCollision === "function" ? opts.resolveCollision : (x, y) => ({ x, y });

    const dx = tx - collie.x;
    const dy = ty - collie.y;
    const dist = Math.hypot(dx, dy);
    const targetSpeed = Math.hypot(tvx, tvy);

    // Hysteresis: start moving at >18px (or when escorting a moving sheep >8px away); stop only when settled (<8px & target near-still)
    const shouldMove = collie.moving
      ? (dist > 8 || targetSpeed > 10)
      : (dist > 18 || (targetSpeed > 12 && dist > 8));

    let desVx = 0;
    let desVy = 0;
    if (shouldMove) {
      if (dist > 72) {
        desVx = (dx / dist) * maxSpeed;
        desVy = (dy / dist) * maxSpeed;
      } else {
        const catchup = clamp(dist / 72, 0, 1);
        const nx = dist > 0.01 ? dx / dist : 0;
        const ny = dist > 0.01 ? dy / dist : 0;
        desVx = tvx + nx * (maxSpeed * catchup * 0.85);
        desVy = tvy + ny * (maxSpeed * catchup * 0.85);
        const desSpd = Math.hypot(desVx, desVy);
        if (desSpd > maxSpeed) {
          desVx = (desVx / desSpd) * maxSpeed;
          desVy = (desVy / desSpd) * maxSpeed;
        }
      }
    }

    // Exponential velocity damping (smooth acceleration & gentle deceleration, zero sudden freeze)
    const blend = 1 - Math.exp(-8.5 * dt);
    collie.vx = (Number(collie.vx || 0)) + (desVx - Number(collie.vx || 0)) * blend;
    collie.vy = (Number(collie.vy || 0)) + (desVy - Number(collie.vy || 0)) * blend;

    const actualSpeed = Math.hypot(collie.vx, collie.vy);
    if (!shouldMove && actualSpeed < 12) {
      collie.vx = 0;
      collie.vy = 0;
      collie.moving = false;
      if (opts.lookTargetPos) {
        collie.dir = resolveDirection(opts.lookTargetPos.x - collie.x, opts.lookTargetPos.y - collie.y + 12, collie.dir);
      }
      return { actualSpeed: 0, moving: false };
    }

    const safe = resolveFn(collie.x + collie.vx * dt, collie.y + collie.vy * dt, 24);
    collie.x = safe.x;
    collie.y = safe.y;
    collie.moving = true;
    // Direction follows travel velocity while moving (never fighting lookTargetPos mid-stride!)
    if (actualSpeed >= 18) {
      collie.dir = resolveDirection(collie.vx, collie.vy, collie.dir);
    }
    // Proportional gait rate: slow stroll -> gentle stride, fast sprint -> brisk stride
    const gaitRate = clamp(actualSpeed / 22, 2.4, 9.4);
    collie.gaitPhase = (Number(collie.gaitPhase || 0) + dt * gaitRate) % 4;
    return { actualSpeed, moving: true };
  }

  /**
   * Spawn 5 warm golden 5-pointed star particles into the fixed pool (2.5s natural fade-out, zero GC).
   */
  function spawnStarParticles(pool, x, y, count) {
    if (!Array.isArray(pool)) return 0;
    const target = Math.max(1, Math.min(8, Number(count || 5)));
    const colors = ["#ffd54f", "#ffca28", "#ffe082", "#fff176", "#f5b041"];
    let spawned = 0;
    for (let i = 0; i < pool.length && spawned < target; i++) {
      const p = pool[i];
      if (!p.active) {
        const ang = -Math.PI * 0.85 + (spawned / Math.max(1, target - 1)) * Math.PI * 0.70;
        const speed = 26 + (spawned % 3) * 10;
        p.active = true;
        p.kind = "star";
        p.x = x + Math.cos(ang) * 12;
        p.y = y - 6;
        p.vx = Math.cos(ang) * speed;
        p.vy = -38 - (spawned % 2) * 14;
        p.life = 0;
        p.maxLife = 2.5;
        p.r = 7.2 - (spawned % 2) * 1.1;
        p.phase = spawned * 1.25;
        p.color = colors[spawned % colors.length];
        spawned++;
      }
    }
    return spawned;
  }

  /**
   * Draw a crisp warm-gold 5-pointed celebration star with gentle twinkle rotation.
   */
  function drawStarGlyph(ctx, x, y, r, color, rot, alpha) {
    const outer = r || 7;
    const inner = outer * 0.44;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot || 0);
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.fillStyle = color || "#ffd54f";
    ctx.strokeStyle = "rgba(184, 118, 22, 0.55)";
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    for (let i = 0; i < 10; i++) {
      const rad = i % 2 === 0 ? outer : inner;
      const a = (i * Math.PI) / 5 - Math.PI / 2;
      if (i === 0) ctx.moveTo(Math.cos(a) * rad, Math.sin(a) * rad);
      else ctx.lineTo(Math.cos(a) * rad, Math.sin(a) * rad);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
  /**
   * Visual-width-aware topic label truncation for meadow sheep overhead pills.
   * Caps at ~11.5 CJK-equivalent width units (CJK/fullwidth = 1.0, ASCII = 0.56) so ultra-long titles
   * never stretch into giant banners on the grass while full titles remain intact in popovers/dropdowns.
   */
  function truncateTopicLabel(raw, maxUnits) {
    const s = String(raw || "").trim();
    const limit = Number(maxUnits || 11.5);
    if (!s) return "";
    let units = 0;
    let out = "";
    for (const ch of s) {
      const code = ch.codePointAt(0) || 0;
      const w = (code > 0x2e7f) ? 1.0 : 0.56;
      if (units + w > limit) {
        return out.trimEnd() + "…";
      }
      out += ch;
      units += w;
    }
    return s;
  }

  const api = Object.freeze({
    DIRECTIONS,
    SHEET_CELL,
    SHEET_ANCHOR_X,
    SHEET_ANCHOR_Y,
    MAX_ECO_PARTICLES,
    ECO_KINDS,
    WEATHER_ECO_SPECS,
    PET_COATS,
    resolveDirection,
    truncateTopicLabel,
    drawContactShadow,
    drawHoverFocusRing,
    drawHeartGlyph,
    drawStarGlyph,
    drawButterflyGlyph,
    getWeatherEcoSpec,
    countEcoParticles,
    createWhistleRally,
    stepWhistleRally,
    computeRallyPoint,
    computeRallyFanTargets,
    resolveLabelRects,
    pickNextTopicForState,
    detectCompletedTopics,
    detectStartedWorkingTopics,
    pickCollieBehaviorTarget,
    stepCollieFollow,
    getWhistleBubbleText,
    getPettingReaction,
    spawnHeartParticles,
    spawnStarParticles,
    computeSingleSpriteWalkPose,
    didCrossFootstepLanding,
    drawTopicSheep,
    drawRouterPet,
  });

  global.ColliePastureCreatures = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
