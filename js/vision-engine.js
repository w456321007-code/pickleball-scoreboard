/**
 * PickleVision Hybrid Browser Vision Engine
 * Pure Canvas 2D pixel processing (zero external libraries or WASM).
 *
 * Capabilities:
 * 1. Ball & Landing Tracker:
 *    - HSV optic yellow-green segmentation + frame-to-frame motion mask
 *    - Grid-cluster blob detection rejecting stationary objects & noise
 *    - Trajectory tracking & vertical velocity bounce detector
 *    - 4-corner calibrated court IN/OUT & same-side double-bounce dead-ball calls
 * 2. Raised-Hand Gesture Zones (Top-Left, Top-Center Undo, Top-Right):
 *    - Adaptive EMA running background subtraction (freezes during active hold)
 *    - Configurable hold duration (~1.1s) with real-time progress bar
 *    - Configurable global cooldown (~2.5s) preventing accidental repeat triggers
 */

import {
  DEFAULT_COURT_QUAD,
  cloneQuad,
  classifyBounce,
  getNetMidline,
  getKitchenLines,
  getPointCourtSide,
  rgbToHsv,
  hueDistance,
} from './geometry.js';

export const GESTURE_ZONES = [
  {
    id: 'left_score',
    label: '舉左手 · 左方贏球',
    shortLabel: '左方得分',
    color: '#3b9eff',
    rect: { x: 0.025, y: 0.035, w: 0.19, h: 0.25 },
  },
  {
    id: 'undo',
    label: '正上方 · 手勢復原',
    shortLabel: '手勢復原',
    color: '#f59e0b',
    rect: { x: 0.405, y: 0.025, w: 0.19, h: 0.21 },
  },
  {
    id: 'right_score',
    label: '舉右手 · 右方贏球',
    shortLabel: '右方得分',
    color: '#ff7a2f',
    rect: { x: 0.785, y: 0.035, w: 0.19, h: 0.25 },
  },
];

export class VisionEngine {
  constructor(options = {}) {
    this.procWidth = options.procWidth || 320;
    this.procHeight = options.procHeight || 180;

    // Offscreen processing canvas
    this.procCanvas = document.createElement('canvas');
    this.procCanvas.width = this.procWidth;
    this.procCanvas.height = this.procHeight;
    this.procCtx = this.procCanvas.getContext('2d', { willReadFrequently: true });

    // Optional debug mask canvas
    this.maskCanvas = document.createElement('canvas');
    this.maskCanvas.width = this.procWidth;
    this.maskCanvas.height = this.procHeight;
    this.maskCtx = this.maskCanvas.getContext('2d');
    this.maskImageData = this.maskCtx.createImageData(this.procWidth, this.procHeight);

    const pixelCount = this.procWidth * this.procHeight;
    this.prevLuma = new Uint8Array(pixelCount);
    this.hasPrevFrame = false;

    // Adaptive background RGB buffers for gesture zones
    this.bgR = new Float32Array(pixelCount);
    this.bgG = new Float32Array(pixelCount);
    this.bgB = new Float32Array(pixelCount);
    this.bgInitialized = false;
    this.bgWarmupFrames = 0;

    // Configurable vision parameters
    this.config = {
      ballTrackingEnabled: true,
      gestureEnabled: true,
      showMask: false,
      hueCenter: 72,       // Optic neon yellow-green pickleball (~65–82°)
      hueTolerance: 24,    // ±24°
      minSat: 0.34,
      minVal: 0.38,
      motionThreshold: 18, // Luma delta to reject stationary objects
      gestureHoldSec: 1.1,
      gestureCooldownSec: 2.5,
      gestureSensitivity: 0.17, // Ratio of changed pixels inside ROI
      gesturePixelDiff: 32,     // Per-channel Manhattan/avg diff vs bg
      ballEventCooldownSec: 2.4,
      doubleBounceWindowSec: 2.1,
      netOffset: 0,
    };

    // Court calibration quad (normalized 0..1)
    this.courtQuad = cloneQuad(DEFAULT_COURT_QUAD);

    // Ball tracking state
    this.trail = []; // { x, y, t, vy, vx, r }
    this.lastBall = null;
    this.lastBounce = null; // { x, y, side, isIn, t }
    this.bounceMarkers = []; // Visual markers rendered on overlay
    this.lastBallEventTime = -10;
    this.prevVy = 0;
    this.lastBounceTime = -10;
    this.ballOriginSide = null;
    this.framesSinceBall = 0;

    // Gesture zone state
    this.gestureStates = {};
    for (const z of GESTURE_ZONES) {
      this.gestureStates[z.id] = {
        ratio: 0,
        active: false,
        holdElapsed: 0,
        progress: 0,
      };
    }
    this.gestureCooldownUntil = 0;
    this.lastFrameTime = 0;

    // Telemetry stats
    this.stats = {
      fps: 0,
      ballDetected: false,
      ballPixels: 0,
      lastEventText: '待命中',
    };
    this._fpsFrames = 0;
    this._fpsLastMark = performance.now();

    // Callback fired when an automated vision event occurs
    this.onVisionEvent = options.onVisionEvent || (() => {});
  }

  updateConfig(partial) {
    Object.assign(this.config, partial);
  }

  resetCourtQuad() {
    this.courtQuad = cloneQuad(DEFAULT_COURT_QUAD);
    this.config.netOffset = 0;
  }

  resetBackgroundModel() {
    this.bgInitialized = false;
    this.bgWarmupFrames = 0;
    this.hasPrevFrame = false;
    for (const z of GESTURE_ZONES) {
      const st = this.gestureStates[z.id];
      st.active = false;
      st.holdElapsed = 0;
      st.progress = 0;
      st.ratio = 0;
    }
  }

  resetTrackingState() {
    this.trail = [];
    this.lastBall = null;
    this.lastBounce = null;
    this.prevVy = 0;
    this.ballOriginSide = null;
    this.hasPrevFrame = false;
  }

  /**
   * Eyedropper color sampling at normalized coordinates (nx, ny) from the latest processed frame.
   */
  sampleColorAt(nx, ny) {
    const px = Math.max(2, Math.min(this.procWidth - 3, Math.round(nx * this.procWidth)));
    const py = Math.max(2, Math.min(this.procHeight - 3, Math.round(ny * this.procHeight)));
    const patch = this.procCtx.getImageData(px - 2, py - 2, 5, 5).data;

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    const count = 25;
    for (let i = 0; i < patch.length; i += 4) {
      sumR += patch[i];
      sumG += patch[i + 1];
      sumB += patch[i + 2];
    }
    const r = Math.round(sumR / count);
    const g = Math.round(sumG / count);
    const b = Math.round(sumB / count);
    const hsv = rgbToHsv(r, g, b);

    this.config.hueCenter = Math.round(hsv.h);
    this.config.minSat = Math.max(0.18, Math.min(0.75, Number((hsv.s * 0.58).toFixed(2))));
    this.config.minVal = Math.max(0.2, Math.min(0.75, Number((hsv.v * 0.55).toFixed(2))));

    return {
      r,
      g,
      b,
      hex: `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`,
      hsv,
    };
  }

  /**
   * Main per-frame processing entry point.
   * @param {HTMLVideoElement | HTMLCanvasElement} source
   * @param {number} nowMs performance.now()
   */
  processFrame(source, nowMs = performance.now()) {
    const w = this.procWidth;
    const h = this.procHeight;

    // Guard against unready video frames
    if (source instanceof HTMLVideoElement) {
      if (source.readyState < 2 || source.videoWidth === 0) return;
    }

    const dt = this.lastFrameTime > 0 ? Math.min(0.12, (nowMs - this.lastFrameTime) / 1000) : 1 / 30;
    this.lastFrameTime = nowMs;

    // Update FPS meter
    this._fpsFrames += 1;
    if (nowMs - this._fpsLastMark >= 500) {
      this.stats.fps = Math.round((this._fpsFrames * 1000) / (nowMs - this._fpsLastMark));
      this._fpsFrames = 0;
      this._fpsLastMark = nowMs;
    }

    // Draw source downscaled to processing buffer
    this.procCtx.drawImage(source, 0, 0, w, h);
    const frame = this.procCtx.getImageData(0, 0, w, h);
    const data = frame.data;

    // 1. Ball tracking (HSV + Motion Mask)
    if (this.config.ballTrackingEnabled) {
      this._processBallTracking(data, w, h, nowMs / 1000, dt);
    } else {
      this.stats.ballDetected = false;
      this.stats.ballPixels = 0;
      this.trail = [];
    }

    // 2. Gesture ROI recognition (Adaptive Background Subtraction)
    if (this.config.gestureEnabled) {
      this._processGestureZones(data, w, h, nowMs / 1000, dt);
    } else {
      for (const z of GESTURE_ZONES) {
        this.gestureStates[z.id].active = false;
        this.gestureStates[z.id].holdElapsed = 0;
        this.gestureStates[z.id].progress = 0;
      }
    }

    // Prune expired bounce visual markers (keep for 2.6s)
    const nowSec = nowMs / 1000;
    this.bounceMarkers = this.bounceMarkers.filter((m) => nowSec - m.t < 2.6);
  }

  _processBallTracking(data, w, h, nowSec, dt) {
    const { hueCenter, hueTolerance, minSat, minVal, motionThreshold, showMask } = this.config;
    const prevLuma = this.prevLuma;
    const hasPrev = this.hasPrevFrame;
    const maskData = showMask ? this.maskImageData.data : null;

    // Coarse 16x9 spatial hash grid for fast single-pass blob clustering
    const gridCols = 20;
    const gridRows = 12;
    const cellCount = gridCols * gridRows;
    const cellMass = new Uint16Array(cellCount);
    const cellSumX = new Float32Array(cellCount);
    const cellSumY = new Float32Array(cellCount);

    let totalHits = 0;

    for (let y = 0; y < h; y++) {
      const rowOff = y * w;
      const gy = Math.min(gridRows - 1, Math.floor((y * gridRows) / h));
      for (let x = 0; x < w; x++) {
        const idx = rowOff + x;
        const p = idx * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];

        // Fast integer luma
        const luma = (r * 77 + g * 150 + b * 29) >> 8;
        const diff = hasPrev ? Math.abs(luma - prevLuma[idx]) : 0;
        prevLuma[idx] = luma;

        let matched = false;
        if (hasPrev && diff >= motionThreshold) {
          // Fast HSV check (only compute full HSV on moving pixels!)
          const max = r > g ? (r > b ? r : b) : g > b ? g : b;
          const v = max / 255;
          if (v >= minVal) {
            const min = r < g ? (r < b ? r : b) : g < b ? g : b;
            const d = max - min;
            const s = max === 0 ? 0 : d / max;
            if (s >= minSat && d > 0) {
              let hue;
              if (max === r) {
                hue = 60 * (((g - b) / d) % 6);
              } else if (max === g) {
                hue = 60 * ((b - r) / d + 2);
              } else {
                hue = 60 * ((r - g) / d + 4);
              }
              if (hue < 0) hue += 360;

              if (hueDistance(hue, hueCenter) <= hueTolerance) {
                matched = true;
                totalHits += 1;
                const gx = Math.min(gridCols - 1, Math.floor((x * gridCols) / w));
                const cIdx = gy * gridCols + gx;
                cellMass[cIdx] += 1;
                cellSumX[cIdx] += x;
                cellSumY[cIdx] += y;
              }
            }
          }
        }

        if (maskData) {
          if (matched) {
            maskData[p] = 200;
            maskData[p + 1] = 245;
            maskData[p + 2] = 55;
            maskData[p + 3] = 215;
          } else if (hasPrev && diff >= motionThreshold) {
            maskData[p] = 60;
            maskData[p + 1] = 140;
            maskData[p + 2] = 255;
            maskData[p + 3] = 65;
          } else {
            maskData[p + 3] = 0;
          }
        }
      }
    }

    this.hasPrevFrame = true;
    this.stats.ballPixels = totalHits;

    if (showMask) {
      this.maskCtx.putImageData(this.maskImageData, 0, 0);
    }

    // Find strongest 3x3 neighborhood cluster
    let bestScore = 0;
    let bestCx = 0;
    let bestCy = 0;
    let bestMass = 0;

    for (let gy = 0; gy < gridRows; gy++) {
      for (let gx = 0; gx < gridCols; gx++) {
        const centerMass = cellMass[gy * gridCols + gx];
        if (centerMass < 3) continue;

        let mass = 0;
        let sx = 0;
        let sy = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = gy + dy;
          if (ny < 0 || ny >= gridRows) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = gx + dx;
            if (nx < 0 || nx >= gridCols) continue;
            const cIdx = ny * gridCols + nx;
            mass += cellMass[cIdx];
            sx += cellSumX[cIdx];
            sy += cellSumY[cIdx];
          }
        }

        // Ignore huge moving yellow blobs (like a yellow jersey) and tiny speckles
        if (mass >= 6 && mass <= 420) {
          const cx = sx / mass / w;
          const cy = sy / mass / h;

          // Continuity bonus if close to previous ball position
          let continuityBonus = 1;
          if (this.lastBall && nowSec - this.lastBall.t < 0.25) {
            const dist = Math.hypot(cx - this.lastBall.x, cy - this.lastBall.y);
            if (dist < 0.16) continuityBonus = 1.6;
          }
          const score = mass * continuityBonus;
          if (score > bestScore) {
            bestScore = score;
            bestCx = cx;
            bestCy = cy;
            bestMass = mass;
          }
        }
      }
    }

    if (bestMass >= 6) {
      this.framesSinceBall = 0;
      this.stats.ballDetected = true;

      let vx = 0;
      let vy = 0;
      if (this.lastBall && nowSec - this.lastBall.t < 0.22) {
        const bdt = Math.max(0.012, nowSec - this.lastBall.t);
        vx = (bestCx - this.lastBall.x) / bdt;
        vy = (bestCy - this.lastBall.y) / bdt;
      }

      // Smooth velocity slightly to suppress 1-frame jitter
      const smoothVy = this.lastBall ? this.prevVy * 0.32 + vy * 0.68 : vy;
      const sample = {
        x: bestCx,
        y: bestCy,
        vx,
        vy: smoothVy,
        mass: bestMass,
        t: nowSec,
      };

      // Track which side the ball originated from when crossing the net
      const currSide = getPointCourtSide(sample, this.courtQuad, this.config.netOffset);
      if (this.lastBall) {
        const prevSide = getPointCourtSide(this.lastBall, this.courtQuad, this.config.netOffset);
        if (prevSide !== currSide) {
          this.ballOriginSide = prevSide;
          // Crossing net resets same-side double-bounce streak
          this.lastBounce = null;
        }
      } else if (!this.ballOriginSide) {
        this.ballOriginSide = currSide;
      }

      this._detectBounce(sample, nowSec);

      this.prevVy = smoothVy;
      this.lastBall = sample;
      this.trail.push(sample);
      if (this.trail.length > 26) {
        this.trail.shift();
      }
    } else {
      this.framesSinceBall += 1;
      this.stats.ballDetected = false;
      if (this.framesSinceBall > 14) {
        this.trail = [];
        this.lastBall = null;
        this.prevVy = 0;
      }
    }
  }

  _detectBounce(curr, nowSec) {
    if (this.trail.length < 3) return;
    if (nowSec - this.lastBounceTime < 0.16) return;

    // Look for a clear downward motion followed by upward rebound (local maximum in y)
    const p1 = this.trail[this.trail.length - 2];
    const p2 = this.trail[this.trail.length - 1];

    const wasFalling = p1.vy > 0.14 || p2.vy > 0.14;
    const nowRising = curr.vy < -0.06;
    const sharpDecel = p2.vy > 0.22 && curr.vy < p2.vy * 0.25 && curr.y >= p1.y - 0.005;

    if (!wasFalling || (!nowRising && !sharpDecel)) return;

    // Bounce point is the lowest y around impact (p2 or curr)
    const impact = p2.y >= curr.y ? p2 : curr;
    this.lastBounceTime = nowSec;

    const result = classifyBounce(impact, this.courtQuad, this.config.netOffset, 0.28);
    if (result.ignored) return;

    this.bounceMarkers.push({
      x: impact.x,
      y: impact.y,
      isIn: result.isIn,
      side: result.side,
      t: nowSec,
      label: result.isIn ? 'IN' : 'OUT',
    });

    const inCooldown = nowSec - this.lastBallEventTime < this.config.ballEventCooldownSec;

    if (result.isOut) {
      // Ball bounced OUT on result.side -> the hitter (origin side or opposite side) faulted!
      // Therefore result.side wins the rally!
      this.lastBounce = null;
      if (!inCooldown) {
        this.lastBallEventTime = nowSec;
        const winnerSide = result.side;
        const hitterLabel = winnerSide === 'left' ? '右方擊球出界' : '左方擊球出界';
        this.stats.lastEventText = `OUT · ${hitterLabel}`;
        this.onVisionEvent({
          kind: 'ball_out',
          action: winnerSide === 'left' ? 'left_score' : 'right_score',
          winnerSide,
          bounceSide: result.side,
          reason: hitterLabel,
          detail: `落點出界（OUT），判定${winnerSide === 'left' ? '左方' : '右方'}贏得此球`,
          point: { x: impact.x, y: impact.y },
        });
      }
      return;
    }

    // Bounce is IN
    if (
      this.lastBounce &&
      this.lastBounce.isIn &&
      this.lastBounce.side === result.side &&
      nowSec - this.lastBounce.t >= 0.16 &&
      nowSec - this.lastBounce.t <= this.config.doubleBounceWindowSec
    ) {
      // Second consecutive IN bounce on the SAME court side -> Double Bounce dead ball!
      // That side failed to return -> opposite side wins the rally!
      this.lastBounce = null;
      if (!inCooldown) {
        this.lastBallEventTime = nowSec;
        const winnerSide = result.side === 'left' ? 'right' : 'left';
        const reason = `${result.side === 'left' ? '左區' : '右區'}兩跳死球`;
        this.stats.lastEventText = `兩跳 · ${reason}`;
        this.onVisionEvent({
          kind: 'double_bounce',
          action: winnerSide === 'left' ? 'left_score' : 'right_score',
          winnerSide,
          bounceSide: result.side,
          reason,
          detail: `${reason}，判定${winnerSide === 'left' ? '左方' : '右方'}贏得此球`,
          point: { x: impact.x, y: impact.y },
        });
      }
    } else {
      if (!inCooldown) {
        this.lastBounce = {
          x: impact.x,
          y: impact.y,
          side: result.side,
          isIn: true,
          t: nowSec,
        };
        this.stats.lastEventText = `IN · ${result.side === 'left' ? '左區' : '右區'}第一跳`;
      }
    }
  }

  _processGestureZones(data, w, h, nowSec, dt) {
    const { gestureHoldSec, gestureCooldownSec, gestureSensitivity, gesturePixelDiff } = this.config;
    const bgR = this.bgR;
    const bgG = this.bgG;
    const bgB = this.bgB;

    // Initialize adaptive background model on first frame
    if (!this.bgInitialized) {
      for (let i = 0, p = 0; i < w * h; i++, p += 4) {
        bgR[i] = data[p];
        bgG[i] = data[p + 1];
        bgB[i] = data[p + 2];
      }
      this.bgInitialized = true;
      this.bgWarmupFrames = 10;
      return;
    }

    if (this.bgWarmupFrames > 0) {
      this.bgWarmupFrames -= 1;
      for (let i = 0, p = 0; i < w * h; i++, p += 4) {
        bgR[i] = bgR[i] * 0.7 + data[p] * 0.3;
        bgG[i] = bgG[i] * 0.7 + data[p + 1] * 0.3;
        bgB[i] = bgB[i] * 0.7 + data[p + 2] * 0.3;
      }
      return;
    }

    const inCooldown = nowSec < this.gestureCooldownUntil;

    for (const zone of GESTURE_ZONES) {
      const st = this.gestureStates[zone.id];
      const x0 = Math.max(0, Math.floor(zone.rect.x * w));
      const y0 = Math.max(0, Math.floor(zone.rect.y * h));
      const x1 = Math.min(w, Math.ceil((zone.rect.x + zone.rect.w) * w));
      const y1 = Math.min(h, Math.ceil((zone.rect.y + zone.rect.h) * h));

      let total = 0;
      let changed = 0;

      for (let y = y0; y < y1; y += 2) {
        const rowOff = y * w;
        for (let x = x0; x < x1; x += 2) {
          const idx = rowOff + x;
          const p = idx * 4;
          const dr = Math.abs(data[p] - bgR[idx]);
          const dg = Math.abs(data[p + 1] - bgG[idx]);
          const db = Math.abs(data[p + 2] - bgB[idx]);
          const avgDiff = (dr + dg + db) * 0.3333;
          total += 1;
          if (avgDiff >= gesturePixelDiff) {
            changed += 1;
          }
        }
      }

      const ratio = total > 0 ? changed / total : 0;
      st.ratio = ratio;
      const isForeground = ratio >= gestureSensitivity;

      // Adapt background ONLY when zone is idle so a held hand does not fade into background!
      if (!isForeground) {
        const alpha = 0.025;
        for (let y = y0; y < y1; y += 2) {
          const rowOff = y * w;
          for (let x = x0; x < x1; x += 2) {
            const idx = rowOff + x;
            const p = idx * 4;
            bgR[idx] += (data[p] - bgR[idx]) * alpha;
            bgG[idx] += (data[p + 1] - bgG[idx]) * alpha;
            bgB[idx] += (data[p + 2] - bgB[idx]) * alpha;
          }
        }
      }

      if (inCooldown) {
        st.active = false;
        st.holdElapsed = 0;
        st.progress = 0;
        continue;
      }

      if (isForeground) {
        st.active = true;
        st.holdElapsed = Math.min(gestureHoldSec, st.holdElapsed + dt);
        st.progress = Math.min(1, st.holdElapsed / Math.max(0.2, gestureHoldSec));

        if (st.holdElapsed >= gestureHoldSec) {
          this.gestureCooldownUntil = nowSec + gestureCooldownSec;
          // Reset all zone timers
          for (const z of GESTURE_ZONES) {
            this.gestureStates[z.id].active = false;
            this.gestureStates[z.id].holdElapsed = 0;
            this.gestureStates[z.id].progress = 0;
          }

          this.stats.lastEventText = `手勢觸發 · ${zone.shortLabel}`;
          this.onVisionEvent({
            kind: 'gesture',
            action: zone.id,
            winnerSide: zone.id === 'left_score' ? 'left' : zone.id === 'right_score' ? 'right' : null,
            reason: zone.label,
            detail:
              zone.id === 'undo'
                ? '偵測到正上方長按手勢 → 復原上一步'
                : `偵測到${zone.label}（維持 ${gestureHoldSec.toFixed(1)} 秒）`,
          });
          break;
        }
      } else {
        st.active = false;
        // Fast decay when hand drops
        st.holdElapsed = Math.max(0, st.holdElapsed - dt * 2.6);
        st.progress = Math.min(1, st.holdElapsed / Math.max(0.2, gestureHoldSec));
      }
    }
  }

  getGestureCooldownRemaining(nowSec = performance.now() / 1000) {
    return Math.max(0, this.gestureCooldownUntil - nowSec);
  }

  /**
   * Render all vision overlays (court quad, net line, kitchen lines, ball trail, bounce markers,
   * gesture ROI progress zones, and optional HSV/motion debug mask) onto the display overlay canvas.
   */
  renderOverlay(ctx, width, height, options = {}) {
    const {
      leftTeamName = '藍隊',
      rightTeamName = '橘隊',
      leftColor = '#3b9eff',
      rightColor = '#ff7a2f',
      calibrationLocked = false,
      activeHandle = null,
      eyedropperMode = false,
    } = options;

    const nowSec = performance.now() / 1000;
    ctx.clearRect(0, 0, width, height);

    // Optional HSV/Motion debug mask
    if (this.config.showMask && this.config.ballTrackingEnabled) {
      ctx.save();
      ctx.globalAlpha = 0.72;
      ctx.drawImage(this.maskCanvas, 0, 0, width, height);
      ctx.restore();
    }

    // 1. Court 4-Corner Calibration Quad + Kitchen + Net Midline
    const q = this.courtQuad;
    const pts = {
      tl: { x: q.tl.x * width, y: q.tl.y * height },
      tr: { x: q.tr.x * width, y: q.tr.y * height },
      br: { x: q.br.x * width, y: q.br.y * height },
      bl: { x: q.bl.x * width, y: q.bl.y * height },
    };

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pts.tl.x, pts.tl.y);
    ctx.lineTo(pts.tr.x, pts.tr.y);
    ctx.lineTo(pts.br.x, pts.br.y);
    ctx.lineTo(pts.bl.x, pts.bl.y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(200, 241, 53, 0.06)';
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = calibrationLocked ? 'rgba(200, 241, 53, 0.55)' : 'rgba(200, 241, 53, 0.92)';
    ctx.stroke();

    // Kitchen lines (subtle dashed guide)
    const kitchens = getKitchenLines(q, this.config.netOffset);
    ctx.setLineDash([5, 6]);
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    for (const kLine of [kitchens.left, kitchens.right]) {
      ctx.beginPath();
      ctx.moveTo(kLine.top.x * width, kLine.top.y * height);
      ctx.lineTo(kLine.bottom.x * width, kLine.bottom.y * height);
      ctx.stroke();
    }

    // Center Net Midline
    const net = getNetMidline(q, this.config.netOffset);
    ctx.setLineDash([8, 6]);
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.beginPath();
    ctx.moveTo(net.top.x * width, net.top.y * height);
    ctx.lineTo(net.bottom.x * width, net.bottom.y * height);
    ctx.stroke();
    ctx.setLineDash([]);

    // Court side labels
    const leftCenterX = ((pts.tl.x + pts.bl.x) * 0.5 + (net.top.x * width + net.bottom.x * width) * 0.5) * 0.5;
    const rightCenterX = ((pts.tr.x + pts.br.x) * 0.5 + (net.top.x * width + net.bottom.x * width) * 0.5) * 0.5;
    const labelY = Math.min(height - 14, Math.max(pts.bl.y, pts.br.y) - 12);

    ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillStyle = leftColor;
    ctx.fillText(`◀ ${leftTeamName}`, leftCenterX, labelY);
    ctx.fillStyle = rightColor;
    ctx.fillText(`${rightTeamName} ▶`, rightCenterX, labelY);

    // Draggable Corner Handles (TL, TR, BR, BL)
    if (!calibrationLocked) {
      const handleDefs = [
        { key: 'tl', label: 'TL', pt: pts.tl },
        { key: 'tr', label: 'TR', pt: pts.tr },
        { key: 'br', label: 'BR', pt: pts.br },
        { key: 'bl', label: 'BL', pt: pts.bl },
      ];
      for (const h of handleDefs) {
        const isHot = activeHandle === h.key;
        const r = isHot ? 14 : 11;
        ctx.beginPath();
        ctx.arc(h.pt.x, h.pt.y, r, 0, Math.PI * 2);
        ctx.fillStyle = isHot ? '#c8f135' : 'rgba(11, 18, 28, 0.86)';
        ctx.fill();
        ctx.lineWidth = 2.4;
        ctx.strokeStyle = '#c8f135';
        ctx.stroke();

        ctx.font = '700 9px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = isHot ? '#0b121c' : '#e8f5b8';
        ctx.fillText(h.label, h.pt.x, h.pt.y + 0.5);
      }
    }
    ctx.restore();

    // 2. Ball Trajectory Trail & Live Lock Ring
    if (this.config.ballTrackingEnabled && this.trail.length > 0) {
      ctx.save();
      for (let i = 1; i < this.trail.length; i++) {
        const a = this.trail[i - 1];
        const b = this.trail[i];
        const alpha = (i / this.trail.length) * 0.9;
        ctx.beginPath();
        ctx.moveTo(a.x * width, a.y * height);
        ctx.lineTo(b.x * width, b.y * height);
        ctx.lineWidth = 2 + (i / this.trail.length) * 3.5;
        ctx.strokeStyle = `rgba(200, 241, 53, ${alpha.toFixed(2)})`;
        ctx.lineCap = 'round';
        ctx.stroke();
      }

      if (this.lastBall && this.framesSinceBall < 4) {
        const bx = this.lastBall.x * width;
        const by = this.lastBall.y * height;
        ctx.beginPath();
        ctx.arc(bx, by, 13, 0, Math.PI * 2);
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = '#c8f135';
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(bx, by, 4, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
      }
      ctx.restore();
    }

    // 3. Bounce IN / OUT Call Markers
    for (const m of this.bounceMarkers) {
      const age = nowSec - m.t;
      const alpha = Math.max(0, 1 - age / 2.6);
      const mx = m.x * width;
      const my = m.y * height;
      const col = m.isIn ? `rgba(34, 197, 94, ${alpha.toFixed(2)})` : `rgba(239, 68, 68, ${alpha.toFixed(2)})`;

      ctx.save();
      // Expanding impact ring
      const ringR = 10 + Math.min(26, age * 45);
      ctx.beginPath();
      ctx.arc(mx, my, ringR, 0, Math.PI * 2);
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = col;
      ctx.stroke();

      // Tag pill
      ctx.font = '700 11px -apple-system, BlinkMacSystemFont, sans-serif';
      const txt = m.label;
      const tw = ctx.measureText(txt).width + 14;
      ctx.fillStyle = m.isIn
        ? `rgba(22, 163, 74, ${(alpha * 0.92).toFixed(2)})`
        : `rgba(220, 38, 38, ${(alpha * 0.92).toFixed(2)})`;
      this._roundRect(ctx, mx - tw / 2, my - 30, tw, 20, 6);
      ctx.fill();
      ctx.fillStyle = `rgba(255, 255, 255, ${alpha.toFixed(2)})`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(txt, mx, my - 20);
      ctx.restore();
    }

    // 4. Raised-Hand Gesture ROI Zones
    if (this.config.gestureEnabled) {
      const cooldownRem = this.getGestureCooldownRemaining(nowSec);
      const inCooldown = cooldownRem > 0;

      for (const zone of GESTURE_ZONES) {
        const st = this.gestureStates[zone.id];
        const zx = zone.rect.x * width;
        const zy = zone.rect.y * height;
        const zw = zone.rect.w * width;
        const zh = zone.rect.h * height;

        const zoneColor =
          zone.id === 'left_score' ? leftColor : zone.id === 'right_score' ? rightColor : zone.color;
        const title =
          zone.id === 'left_score'
            ? `✋ ${leftTeamName}`
            : zone.id === 'right_score'
              ? `✋ ${rightTeamName}`
              : '✋ 復原 Undo';

        ctx.save();
        this._roundRect(ctx, zx, zy, zw, zh, 10);
        ctx.fillStyle = inCooldown
          ? 'rgba(15, 23, 42, 0.52)'
          : st.active
            ? 'rgba(15, 23, 42, 0.62)'
            : 'rgba(15, 23, 42, 0.34)';
        ctx.fill();

        ctx.lineWidth = st.active ? 2.6 : 1.5;
        ctx.strokeStyle = inCooldown
          ? 'rgba(148, 163, 184, 0.45)'
          : st.active
            ? zoneColor
            : 'rgba(255, 255, 255, 0.32)';
        if (!st.active) ctx.setLineDash([5, 4]);
        ctx.stroke();
        ctx.setLineDash([]);

        // Zone label
        ctx.font = '700 11px -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillStyle = inCooldown ? 'rgba(203, 213, 225, 0.7)' : '#f8fafc';
        ctx.fillText(title, zx + zw / 2, zy + 7);

        // Hold progress bar or cooldown indicator
        const barX = zx + 8;
        const barW = zw - 16;
        const barH = 7;
        const barY = zy + zh - 15;

        this._roundRect(ctx, barX, barY, barW, barH, 4);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
        ctx.fill();

        if (inCooldown) {
          ctx.font = '600 10px -apple-system, sans-serif';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = '#cbd5e1';
          ctx.fillText(`冷卻 ${cooldownRem.toFixed(1)}s`, zx + zw / 2, zy + zh / 2 + 2);
        } else if (st.progress > 0.01) {
          this._roundRect(ctx, barX, barY, Math.max(6, barW * st.progress), barH, 4);
          ctx.fillStyle = zoneColor;
          ctx.fill();

          ctx.font = '700 12px -apple-system, sans-serif';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = '#ffffff';
          ctx.fillText(`${Math.round(st.progress * 100)}%`, zx + zw / 2, zy + zh / 2 + 2);
        }
        ctx.restore();
      }
    }

    // 5. Eyedropper mode banner inside canvas
    if (eyedropperMode) {
      ctx.save();
      ctx.fillStyle = 'rgba(200, 241, 53, 0.92)';
      this._roundRect(ctx, width / 2 - 125, height - 42, 250, 30, 8);
      ctx.fill();
      ctx.font = '700 12px -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif';
      ctx.fillStyle = '#0b121c';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('🎯 點擊畫面中的匹克球以自動取色校準', width / 2, height - 27);
      ctx.restore();
    }
  }

  _roundRect(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }
}
