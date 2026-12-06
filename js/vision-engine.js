/**
 * PickleVision Precision Browser Vision Engine (Pure Canvas 2D, Zero External Models)
 *
 * Upgraded High-Precision CV Pipeline:
 * 1. Two-Stage Ball Tracker:
 *    - Stage 1 (Global 320x180): HSV + frame-diff motion + circularity filter for acquisition
 *    - Stage 2 (High-Res 96x96 ROI @ 2x linear / 4x pixel density): Physics-predicted local crop
 *      directly from full-res video/canvas with connected-component circularity & sub-pixel centroid
 * 2. Projective Homography Court Mapping (3x3 DLT):
 *    - True perspective kitchen/net projection & physical centimeter (cm) line-call margins
 *    - Supports 'full', 'left_half', and 'right_half' split-court coverage modes
 * 3. Sub-Frame Parabolic Bounce Solver + Ground-Bounce vs Paddle-Hit Discriminator:
 *    - Intersects falling & rising trajectories for sub-frame impact (x*, y*)
 *    - Rejects paddle volleys/returns (horizontal vx reversal or kinetic energy spike)
 *    - Outputs calibrated confidence score (0..1) + High-Res Hawk-Eye bounce snapshot
 * 4. Raised-Hand Gesture Zones (Top-Left, Top-Center Undo, Top-Right):
 *    - Adaptive EMA running background subtraction + hold progress + cooldown lock
 */

import {
  DEFAULT_COURT_QUAD,
  VALID_COVERAGE_MODES,
  cloneQuad,
  getDefaultQuadForCoverage,
  getDefaultInnerLines,
  cloneInnerLines,
  buildCourtHomography,
  classifyBounce,
  getNetMidline,
  getKitchenLines,
  getServiceCenterlines,
  getInnerLineHandles,
  updateInnerLineFromScreen,
  getServiceHighlightPolygons,
  getPointCourtSide,
  rgbToHsv,
  hueDistance,
} from './geometry.js';

import {
  evaluateBallBlob,
  predictNextBallPosition,
  analyzeBouncePhysics,
} from './trajectory.js';

export const GESTURE_ZONES = [
  {
    id: 'undo',
    label: '正上方 · 手勢復原',
    shortLabel: '手勢復原',
    color: '#f59e0b',
    rect: { x: 0.405, y: 0.025, w: 0.19, h: 0.21 },
  },
];

export class VisionEngine {
  constructor(options = {}) {
    // Stage-1 Global coarse buffer
    this.procWidth = options.procWidth || 320;
    this.procHeight = options.procHeight || 180;

    this.procCanvas = document.createElement('canvas');
    this.procCanvas.width = this.procWidth;
    this.procCanvas.height = this.procHeight;
    this.procCtx = this.procCanvas.getContext('2d', { willReadFrequently: true });

    // Stage-2 High-Res local ROI buffer (samples 96x96 window at ~640x360 equivalent resolution)
    this.roiSize = 96;
    this.roiRefWidth = 640;
    this.roiRefHeight = 360;
    this.roiCanvas = document.createElement('canvas');
    this.roiCanvas.width = this.roiSize;
    this.roiCanvas.height = this.roiSize;
    this.roiCtx = this.roiCanvas.getContext('2d', { willReadFrequently: true });
    this.roiVisited = new Uint8Array(this.roiSize * this.roiSize);
    this.roiMask = new Uint8Array(this.roiSize * this.roiSize);
    this.roiQueue = new Int32Array(this.roiSize * this.roiSize);
    this.activeRoiRect = null; // Normalized { x, y, w, h } for visual HUD

    // Optional debug mask canvas
    this.maskCanvas = document.createElement('canvas');
    this.maskCanvas.width = this.procWidth;
    this.maskCanvas.height = this.procHeight;
    this.maskCtx = this.maskCanvas.getContext('2d');
    this.maskImageData = this.maskCtx.createImageData(this.procWidth, this.procHeight);

    // High-Res Hawk-Eye Snapshot canvas (360x202)
    this.snapCanvas = document.createElement('canvas');
    this.snapCanvas.width = 360;
    this.snapCanvas.height = 202;
    this.snapCtx = this.snapCanvas.getContext('2d');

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
      coverageMode: 'full',
      ballTrackingEnabled: true,
      gestureEnabled: true,
      highResRoiEnabled: true,
      paddleHitFilterEnabled: true,
      showMask: false,
      hueCenter: 72,
      hueTolerance: 24,
      minSat: 0.34,
      minVal: 0.38,
      motionThreshold: 18,
      gestureHoldSec: 1.1,
      gestureCooldownSec: 2.5,
      gestureSensitivity: 0.17,
      gesturePixelDiff: 32,
      ballEventCooldownSec: 2.4,
      doubleBounceWindowSec: 2.1,
      netOffset: 0,
    };

    // Court calibration quad, adjustable inner lines & cached 3x3 Projective Homography
    this.courtQuad = cloneQuad(DEFAULT_COURT_QUAD);
    this.innerLines = getDefaultInnerLines('full');
    this._quadSig = '';
    this._cachedH = null;

    // Ball tracking state
    this.trail = [];
    this.lastBall = null;
    this.lastBounce = null;
    this.bounceMarkers = [];
    this.lastBallEventTime = -10;
    this.prevVy = 0;
    this.lastBounceTime = -10;
    this.ballOriginSide = null;
    this.framesSinceBall = 0;
    this.pendingReversal = null; // Stores pre-impact falling segment awaiting 2 rising frames
    this._lastSource = null;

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
      trackingStage: 'idle', // 'idle' | 'coarse' | 'roi_hires'
      lastConfidence: 0,
      lastEventText: '待命中',
    };
    this._fpsFrames = 0;
    this._fpsLastMark = performance.now();

    this.onVisionEvent = options.onVisionEvent || (() => {});
  }

  _getHomography() {
    const q = this.courtQuad;
    const sig = `${q.tl.x.toFixed(4)},${q.tl.y.toFixed(4)},${q.tr.x.toFixed(4)},${q.tr.y.toFixed(4)},${q.br.x.toFixed(4)},${q.br.y.toFixed(4)},${q.bl.x.toFixed(4)},${q.bl.y.toFixed(4)}`;
    if (sig !== this._quadSig || !this._cachedH) {
      this._quadSig = sig;
      this._cachedH = buildCourtHomography(q);
    }
    return this._cachedH;
  }

  getActiveGestureZones() {
    return GESTURE_ZONES;
  }

  setCoverageMode(mode, resetQuad = true) {
    const valid = VALID_COVERAGE_MODES.includes(mode) ? mode : 'full';
    this.config.coverageMode = valid;
    if (resetQuad) {
      this.courtQuad = getDefaultQuadForCoverage(valid);
      this.innerLines = getDefaultInnerLines(valid);
      this.config.netOffset = 0;
    } else {
      this.innerLines = cloneInnerLines(this.innerLines, valid);
    }
    this._quadSig = '';
    this.resetTrackingState();
    this.resetBackgroundModel();
  }

  updateConfig(partial) {
    Object.assign(this.config, partial);
  }

  setInnerLines(lines) {
    this.innerLines = cloneInnerLines(lines, this.config.coverageMode);
  }

  resetInnerLines() {
    this.innerLines = getDefaultInnerLines(this.config.coverageMode);
    this.config.netOffset = 0;
  }

  getInnerHandles() {
    return getInnerLineHandles(
      this.courtQuad,
      this.innerLines,
      this.config.coverageMode,
      this._getHomography(),
      this.config.netOffset
    );
  }

  updateInnerHandle(handleKey, screenPt) {
    // Absorb any slider netOffset into innerLines directly when dragging handles so there is no double offset
    if (this.config.coverageMode === 'full' && this.config.netOffset !== 0) {
      const off = this.config.netOffset;
      this.innerLines.netTopU += off;
      this.innerLines.netBottomU += off;
      this.innerLines.leftKitchenU += off;
      this.innerLines.rightKitchenU += off;
      this.config.netOffset = 0;
    }
    this.innerLines = updateInnerLineFromScreen(
      handleKey,
      screenPt,
      this.courtQuad,
      this.innerLines,
      this.config.coverageMode,
      this._getHomography()
    );
  }

  resetCourtQuad() {
    this.courtQuad = getDefaultQuadForCoverage(this.config.coverageMode);
    this.innerLines = getDefaultInnerLines(this.config.coverageMode);
    this.config.netOffset = 0;
    this._quadSig = '';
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
    this.pendingReversal = null;
    this.activeRoiRect = null;
    this.hasPrevFrame = false;
    this.stats.trackingStage = 'idle';
  }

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
   * Capture a crisp high-res Hawk-Eye JPEG thumbnail straight from the live source at impact.
   */
  captureBounceSnapshot(impactPoint, badgeText, isIn) {
    try {
      const ctx = this.snapCtx;
      const w = this.snapCanvas.width;
      const h = this.snapCanvas.height;

      const drawSrc = this._lastSource || this.procCanvas;
      ctx.drawImage(drawSrc, 0, 0, w, h);

      const q = this.courtQuad;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(q.tl.x * w, q.tl.y * h);
      ctx.lineTo(q.tr.x * w, q.tr.y * h);
      ctx.lineTo(q.br.x * w, q.br.y * h);
      ctx.lineTo(q.bl.x * w, q.bl.y * h);
      ctx.closePath();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = 'rgba(200, 241, 53, 0.88)';
      ctx.stroke();

      // Impact target reticle
      const mx = impactPoint.x * w;
      const my = impactPoint.y * h;
      const color = isIn ? '#22c55e' : '#ef4444';

      ctx.beginPath();
      ctx.arc(mx, my, 12, 0, Math.PI * 2);
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = color;
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(mx - 17, my);
      ctx.lineTo(mx - 7, my);
      ctx.moveTo(mx + 7, my);
      ctx.lineTo(mx + 17, my);
      ctx.moveTo(mx, my - 17);
      ctx.lineTo(mx, my - 7);
      ctx.moveTo(mx, my + 7);
      ctx.lineTo(mx, my + 17);
      ctx.lineWidth = 1.6;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(mx, my, 3, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();

      // Top status pill
      ctx.font = '700 11px -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif';
      const tw = Math.min(w - 14, ctx.measureText(badgeText).width + 18);
      ctx.fillStyle = isIn ? 'rgba(22, 163, 74, 0.92)' : 'rgba(220, 38, 38, 0.92)';
      this._roundRect(ctx, 7, 7, tw, 22, 6);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeText, 15, 18);
      ctx.restore();

      return this.snapCanvas.toDataURL('image/jpeg', 0.76);
    } catch {
      return null;
    }
  }

  processFrame(source, nowMs = performance.now()) {
    const w = this.procWidth;
    const h = this.procHeight;

    if (source instanceof HTMLVideoElement) {
      if (source.readyState < 2 || source.videoWidth === 0) return;
    }

    this._lastSource = source;
    const dt = this.lastFrameTime > 0 ? Math.min(0.12, (nowMs - this.lastFrameTime) / 1000) : 1 / 30;
    this.lastFrameTime = nowMs;

    this._fpsFrames += 1;
    if (nowMs - this._fpsLastMark >= 500) {
      this.stats.fps = Math.round((this._fpsFrames * 1000) / (nowMs - this._fpsLastMark));
      this._fpsFrames = 0;
      this._fpsLastMark = nowMs;
    }

    // Draw coarse frame for motion luma history + gesture ROI + Stage-1 search
    this.procCtx.drawImage(source, 0, 0, w, h);
    const frame = this.procCtx.getImageData(0, 0, w, h);
    const data = frame.data;

    if (this.config.ballTrackingEnabled) {
      this._processBallTracking(source, data, w, h, nowMs / 1000, dt);
    } else {
      this.stats.ballDetected = false;
      this.stats.ballPixels = 0;
      this.stats.trackingStage = 'idle';
      this.activeRoiRect = null;
      this.trail = [];
    }

    if (this.config.gestureEnabled) {
      this._processGestureZones(data, w, h, nowMs / 1000, dt);
    } else {
      for (const z of GESTURE_ZONES) {
        this.gestureStates[z.id].active = false;
        this.gestureStates[z.id].holdElapsed = 0;
        this.gestureStates[z.id].progress = 0;
      }
    }

    const nowSec = nowMs / 1000;
    this.bounceMarkers = this.bounceMarkers.filter((m) => nowSec - m.t < 2.8);
  }

  _matchBallColor(r, g, b) {
    const { hueCenter, hueTolerance, minSat, minVal } = this.config;
    const max = r > g ? (r > b ? r : b) : g > b ? g : b;
    const v = max / 255;
    if (v < minVal) return false;
    const min = r < g ? (r < b ? r : b) : g < b ? g : b;
    const d = max - min;
    if (d === 0 || max === 0) return false;
    if (d / max < minSat) return false;

    let hue;
    if (max === r) {
      hue = 60 * (((g - b) / d) % 6);
    } else if (max === g) {
      hue = 60 * ((b - r) / d + 2);
    } else {
      hue = 60 * ((r - g) / d + 4);
    }
    if (hue < 0) hue += 360;
    return hueDistance(hue, hueCenter) <= hueTolerance;
  }

  /**
   * Stage-2 High-Resolution Local ROI Refinement:
   * Crops a 96x96 patch straight from the full-res source centered on (centerX, centerY),
   * checks HSV color + coarse motion presence, runs exact connected-component circularity scoring,
   * and returns sub-pixel centroid { x, y, mass, circularity }.
   */
  _refineBallInHighResRoi(source, centerX, centerY, expectedSpeed = 0) {
    const srcW = source instanceof HTMLVideoElement ? source.videoWidth : source.width;
    const srcH = source instanceof HTMLVideoElement ? source.videoHeight : source.height;
    if (!srcW || !srcH) return null;

    // Normalized ROI window equivalent to 96x96 pixels in a 640x360 frame (0.15 x 0.267 of screen)
    const normW = this.roiSize / this.roiRefWidth;
    const normH = this.roiSize / this.roiRefHeight;
    const rx = Math.max(0, Math.min(1 - normW, centerX - normW * 0.5));
    const ry = Math.max(0, Math.min(1 - normH, centerY - normH * 0.5));

    const sx = rx * srcW;
    const sy = ry * srcH;
    const sw = normW * srcW;
    const sh = normH * srcH;

    const rs = this.roiSize;
    this.roiCtx.drawImage(source, sx, sy, sw, sh, 0, 0, rs, rs);
    const roiData = this.roiCtx.getImageData(0, 0, rs, rs).data;

    const mask = this.roiMask;
    const visited = this.roiVisited;
    mask.fill(0);
    visited.fill(0);

    const prevLuma = this.prevLuma;
    const pw = this.procWidth;
    const ph = this.procHeight;
    const motionThresh = Math.max(8, this.config.motionThreshold * 0.85);
    let hits = 0;

    for (let y = 0; y < rs; y++) {
      const ny = ry + (y + 0.5) / rs * normH;
      const py = Math.min(ph - 1, Math.max(0, Math.floor(ny * ph)));
      const pRowOff = py * pw;
      const rRowOff = y * rs;

      for (let x = 0; x < rs; x++) {
        const idx = rRowOff + x;
        const p = idx * 4;
        const r = roiData[p];
        const g = roiData[p + 1];
        const b = roiData[p + 2];

        if (!this._matchBallColor(r, g, b)) continue;

        // Cross-check motion against previous coarse frame luma at this normalized coordinate
        const nx = rx + (x + 0.5) / rs * normW;
        const px = Math.min(pw - 1, Math.max(0, Math.floor(nx * pw)));
        const luma = (r * 77 + g * 150 + b * 29) >> 8;
        const diff = Math.abs(luma - prevLuma[pRowOff + px]);
        if (this.hasPrevFrame && diff >= motionThresh) {
          mask[idx] = 1;
          hits += 1;
        }
      }
    }

    if (hits < 8) return null;

    // Connected-component BFS inside 96x96 ROI for exact circularity & sub-pixel centroid
    const queue = this.roiQueue;
    let best = null;

    for (let i = 0; i < rs * rs; i++) {
      if (!mask[i] || visited[i]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = i;
      visited[i] = 1;

      let mass = 0;
      let sumX = 0;
      let sumY = 0;
      let minX = rs;
      let maxX = 0;
      let minY = rs;
      let maxY = 0;

      while (head < tail) {
        const cur = queue[head++];
        const cy = (cur / rs) | 0;
        const cx = cur - cy * rs;
        mass += 1;
        sumX += cx;
        sumY += cy;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        // 4-neighbor expansion
        if (cx > 0 && mask[cur - 1] && !visited[cur - 1]) {
          visited[cur - 1] = 1;
          queue[tail++] = cur - 1;
        }
        if (cx < rs - 1 && mask[cur + 1] && !visited[cur + 1]) {
          visited[cur + 1] = 1;
          queue[tail++] = cur + 1;
        }
        if (cy > 0 && mask[cur - rs] && !visited[cur - rs]) {
          visited[cur - rs] = 1;
          queue[tail++] = cur - rs;
        }
        if (cy < rs - 1 && mask[cur + rs] && !visited[cur + rs]) {
          visited[cur + rs] = 1;
          queue[tail++] = cur + rs;
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      const evalRes = evaluateBallBlob({
        mass,
        width: bw,
        height: bh,
        minMass: 10,
        maxMass: 900,
        expectedSpeed,
      });

      if (!evalRes.valid) continue;

      const normCx = rx + ((sumX / mass + 0.5) / rs) * normW;
      const normCy = ry + ((sumY / mass + 0.5) / rs) * normH;
      const distPenalty = 1 / (1 + Math.hypot(normCx - centerX, normCy - centerY) * 10);
      const totalScore = evalRes.score * distPenalty;

      if (!best || totalScore > best.score) {
        best = {
          x: normCx,
          y: normCy,
          mass,
          circularity: evalRes.circularity,
          score: totalScore,
          roiRect: { x: rx, y: ry, w: normW, h: normH },
        };
      }
    }

    return best;
  }

  _processBallTracking(source, data, w, h, nowSec, dt) {
    const { motionThreshold, showMask, coverageMode, highResRoiEnabled } = this.config;
    const prevLuma = this.prevLuma;
    const hasPrev = this.hasPrevFrame;
    const maskData = showMask ? this.maskImageData.data : null;

    // Try Stage-2 High-Res ROI first if we already have an active ball lock!
    // (Note: must run BEFORE overwriting prevLuma with current frame!)
    let detection = null;
    if (
      highResRoiEnabled &&
      hasPrev &&
      this.lastBall &&
      this.framesSinceBall <= 3 &&
      nowSec - this.lastBall.t < 0.2
    ) {
      const pred = predictNextBallPosition(this.trail, dt);
      if (pred) {
        const roiHit = this._refineBallInHighResRoi(source, pred.x, pred.y, pred.speed);
        if (roiHit) {
          detection = {
            x: roiHit.x,
            y: roiHit.y,
            mass: roiHit.mass,
            circularity: roiHit.circularity,
            stage: 'roi_hires',
          };
          this.activeRoiRect = roiHit.roiRect;
        }
      }
    }

    // Always update prevLuma & run Stage-1 coarse acquisition when ROI missed or showMask is ON
    const needCoarseSearch = !detection;
    const gridCols = 20;
    const gridRows = 12;
    const cellCount = gridCols * gridRows;
    const cellMass = needCoarseSearch ? new Uint16Array(cellCount) : null;
    const cellSumX = needCoarseSearch ? new Float32Array(cellCount) : null;
    const cellSumY = needCoarseSearch ? new Float32Array(cellCount) : null;
    const cellMinX = needCoarseSearch ? new Uint16Array(cellCount).fill(w) : null;
    const cellMaxX = needCoarseSearch ? new Uint16Array(cellCount) : null;
    const cellMinY = needCoarseSearch ? new Uint16Array(cellCount).fill(h) : null;
    const cellMaxY = needCoarseSearch ? new Uint16Array(cellCount) : null;

    let totalHits = 0;

    for (let y = 0; y < h; y++) {
      const rowOff = y * w;
      const gy = needCoarseSearch ? Math.min(gridRows - 1, Math.floor((y * gridRows) / h)) : 0;
      for (let x = 0; x < w; x++) {
        const idx = rowOff + x;
        const p = idx * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];

        const luma = (r * 77 + g * 150 + b * 29) >> 8;
        const diff = hasPrev ? Math.abs(luma - prevLuma[idx]) : 0;
        prevLuma[idx] = luma;

        let matched = false;
        if ((needCoarseSearch || maskData) && hasPrev && diff >= motionThreshold) {
          if (this._matchBallColor(r, g, b)) {
            matched = true;
            totalHits += 1;
            if (needCoarseSearch) {
              const gx = Math.min(gridCols - 1, Math.floor((x * gridCols) / w));
              const cIdx = gy * gridCols + gx;
              cellMass[cIdx] += 1;
              cellSumX[cIdx] += x;
              cellSumY[cIdx] += y;
              if (x < cellMinX[cIdx]) cellMinX[cIdx] = x;
              if (x > cellMaxX[cIdx]) cellMaxX[cIdx] = x;
              if (y < cellMinY[cIdx]) cellMinY[cIdx] = y;
              if (y > cellMaxY[cIdx]) cellMaxY[cIdx] = y;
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
    if (showMask) {
      this.maskCtx.putImageData(this.maskImageData, 0, 0);
    }

    // Stage-1 coarse cluster search with circularity check
    if (needCoarseSearch) {
      this.activeRoiRect = null;
      let bestScore = 0;
      let bestCandidate = null;

      for (let gy = 0; gy < gridRows; gy++) {
        for (let gx = 0; gx < gridCols; gx++) {
          const centerMass = cellMass[gy * gridCols + gx];
          if (centerMass < 3) continue;

          let mass = 0;
          let sx = 0;
          let sy = 0;
          let minX = w;
          let maxX = 0;
          let minY = h;
          let maxY = 0;

          for (let dy = -1; dy <= 1; dy++) {
            const ny = gy + dy;
            if (ny < 0 || ny >= gridRows) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = gx + dx;
              if (nx < 0 || nx >= gridCols) continue;
              const cIdx = ny * gridCols + nx;
              if (cellMass[cIdx] === 0) continue;
              mass += cellMass[cIdx];
              sx += cellSumX[cIdx];
              sy += cellSumY[cIdx];
              if (cellMinX[cIdx] < minX) minX = cellMinX[cIdx];
              if (cellMaxX[cIdx] > maxX) maxX = cellMaxX[cIdx];
              if (cellMinY[cIdx] < minY) minY = cellMinY[cIdx];
              if (cellMaxY[cIdx] > maxY) maxY = cellMaxY[cIdx];
            }
          }

          const evalRes = evaluateBallBlob({
            mass,
            width: maxX - minX + 1,
            height: maxY - minY + 1,
            minMass: 5,
            maxMass: 420,
          });
          if (!evalRes.valid) continue;

          const cx = sx / mass / w;
          const cy = sy / mass / h;
          let continuityBonus = 1;
          if (this.lastBall && nowSec - this.lastBall.t < 0.25) {
            if (Math.hypot(cx - this.lastBall.x, cy - this.lastBall.y) < 0.18) {
              continuityBonus = 1.65;
            }
          }

          const score = evalRes.score * continuityBonus;
          if (score > bestScore) {
            bestScore = score;
            bestCandidate = {
              x: cx,
              y: cy,
              mass,
              circularity: evalRes.circularity,
              stage: 'coarse',
            };
          }
        }
      }

      detection = bestCandidate;
    }

    if (detection) {
      this.framesSinceBall = 0;
      this.stats.ballDetected = true;
      this.stats.ballPixels = detection.stage === 'roi_hires' ? detection.mass : totalHits;
      this.stats.trackingStage = detection.stage;

      let vx = 0;
      let vy = 0;
      if (this.lastBall && nowSec - this.lastBall.t < 0.22) {
        const bdt = Math.max(0.012, nowSec - this.lastBall.t);
        vx = (detection.x - this.lastBall.x) / bdt;
        vy = (detection.y - this.lastBall.y) / bdt;
      }

      const smoothVy = this.lastBall ? this.prevVy * 0.28 + vy * 0.72 : vy;
      const sample = {
        x: detection.x,
        y: detection.y,
        vx,
        vy: smoothVy,
        rawVy: vy,
        mass: detection.mass,
        circularity: detection.circularity,
        stage: detection.stage,
        t: nowSec,
      };

      const H = this._getHomography();
      const currSide = getPointCourtSide(
        sample,
        this.courtQuad,
        this.config.netOffset,
        coverageMode,
        H,
        this.innerLines
      );
      if (this.lastBall) {
        const prevSide = getPointCourtSide(
          this.lastBall,
          this.courtQuad,
          this.config.netOffset,
          coverageMode,
          H,
          this.innerLines
        );
        if (prevSide !== currSide) {
          this.ballOriginSide = prevSide;
          this.lastBounce = null;
        }
      } else if (!this.ballOriginSide) {
        this.ballOriginSide = currSide;
      }

      this._updateBounceStateMachine(sample, nowSec);

      this.prevVy = smoothVy;
      this.lastBall = sample;
      this.trail.push(sample);
      if (this.trail.length > 28) {
        this.trail.shift();
      }
    } else {
      this.framesSinceBall += 1;
      this.stats.ballDetected = false;
      this.stats.ballPixels = 0;
      if (this.framesSinceBall > 3) {
        this.activeRoiRect = null;
        this.stats.trackingStage = 'idle';
      }
      if (this.framesSinceBall > 14) {
        this.trail = [];
        this.lastBall = null;
        this.prevVy = 0;
        this.pendingReversal = null;
      }
    }
  }

  /**
   * Two-step Sub-Frame Bounce State Machine:
   * Step A: Detects vertical velocity reversal using zero-lag rawVy and captures strictly falling points.
   * Step B: On the next frame (having 2+ post-impact rising points), runs analyzeBouncePhysics()
   *         to solve exact sub-frame intersection (x*, y*) and filter out paddle returns/volleys.
   */
  _updateBounceStateMachine(curr, nowSec) {
    if (this.pendingReversal) {
      this.pendingReversal.risingPts.push(curr);
      if (this.pendingReversal.risingPts.length >= 2) {
        const { fallingPts, risingPts } = this.pendingReversal;
        this.pendingReversal = null;
        this._resolveAnalyzedBounce(fallingPts, risingPts, nowSec);
      }
      return;
    }

    if (this.trail.length < 3) return;
    if (nowSec - this.lastBounceTime < 0.16) return;

    const p1 = this.trail[this.trail.length - 2];
    const p2 = this.trail[this.trail.length - 1];

    const p1Vy = p1.rawVy ?? p1.vy;
    const p2Vy = p2.rawVy ?? p2.vy;
    const currVy = curr.rawVy ?? curr.vy;

    const wasFalling = p1Vy > 0.14 || p2Vy > 0.14;
    const nowRising = currVy < -0.05;
    const sharpDecel = p2Vy > 0.22 && currVy < p2Vy * 0.25 && curr.y >= p1.y - 0.005;

    if (!wasFalling || (!nowRising && !sharpDecel)) return;

    // Collect strictly falling points leading into the bounce (exclude flattened vertex if already turning)
    const recent = this.trail.slice(Math.max(0, this.trail.length - 4));
    const fallingPts =
      p2Vy <= 0.08 && recent.length >= 3 ? recent.slice(0, recent.length - 1) : recent.slice(-3);

    this.pendingReversal = {
      fallingPts,
      risingPts: p2Vy <= 0.08 ? [p2, curr] : [curr],
    };
    if (this.pendingReversal.risingPts.length >= 2) {
      const { fallingPts: fp, risingPts: rp } = this.pendingReversal;
      this.pendingReversal = null;
      this._resolveAnalyzedBounce(fp, rp, nowSec);
    }
  }

  _resolveAnalyzedBounce(fallingPts, risingPts, nowSec) {
    const physics = analyzeBouncePhysics(fallingPts, risingPts);

    if (!physics.isGroundBounce) {
      if (physics.isPaddleHit && this.config.paddleHitFilterEnabled) {
        this.stats.lastEventText = '排除揮拍擊球';
        return;
      }
      // If paddle-hit filter is disabled, fall back to lowest point
      if (this.config.paddleHitFilterEnabled) return;
    }

    const impact = physics.impact || fallingPts[fallingPts.length - 1];
    const confidence = physics.confidence || 0.7;
    this.lastBounceTime = nowSec;
    this.stats.lastConfidence = confidence;

    const H = this._getHomography();
    const result = classifyBounce(
      impact,
      this.courtQuad,
      this.config.netOffset,
      0.28,
      this.config.coverageMode,
      H,
      this.innerLines
    );
    if (result.ignored) return;

    const marginAbs = Math.abs(result.marginCm || 0);
    const marginTag = result.isIn ? (result.inKitchen ? 'IN · 廚房' : 'IN') : `OUT ${marginAbs}cm`;

    this.bounceMarkers.push({
      x: impact.x,
      y: impact.y,
      isIn: result.isIn,
      side: result.side,
      marginCm: result.marginCm,
      confidence,
      t: nowSec,
      label: marginTag,
    });

    const inCooldown = nowSec - this.lastBallEventTime < this.config.ballEventCooldownSec;
    const confPct = Math.round(confidence * 100);
    const isBorderline = confidence < 0.72 || (!result.isIn && marginAbs <= 8);

    if (result.isOut) {
      this.lastBounce = null;
      if (!inCooldown) {
        this.lastBallEventTime = nowSec;
        const winnerSide = result.side;
        const hitterLabel = winnerSide === 'left' ? '右方擊球出界' : '左方擊球出界';
        const snapBadge = `OUT +${marginAbs}cm · 信心 ${confPct}%`;
        const snapshotDataUrl = this.captureBounceSnapshot(impact, snapBadge, false);
        this.stats.lastEventText = `OUT +${marginAbs}cm (${confPct}%)`;
        this.onVisionEvent({
          kind: 'ball_out',
          action: winnerSide === 'left' ? 'left_score' : 'right_score',
          winnerSide,
          bounceSide: result.side,
          coverageMode: this.config.coverageMode,
          confidence,
          marginCm: result.marginCm,
          isBorderline,
          reason: `${hitterLabel}（出界 ${marginAbs}cm）`,
          detail: `落點出界 ${marginAbs}cm（信心 ${confPct}%），判定${winnerSide === 'left' ? '左方' : '右方'}贏得此球`,
          point: { x: impact.x, y: impact.y },
          snapshotDataUrl,
        });
      }
      return;
    }

    if (
      this.lastBounce &&
      this.lastBounce.isIn &&
      this.lastBounce.side === result.side &&
      nowSec - this.lastBounce.t >= 0.16 &&
      nowSec - this.lastBounce.t <= this.config.doubleBounceWindowSec
    ) {
      this.lastBounce = null;
      if (!inCooldown) {
        this.lastBallEventTime = nowSec;
        const winnerSide = result.side === 'left' ? 'right' : 'left';
        const reason = `${result.side === 'left' ? '左區' : '右區'}兩跳死球`;
        const snapBadge = `兩跳死球 · 信心 ${confPct}%`;
        const snapshotDataUrl = this.captureBounceSnapshot(impact, snapBadge, true);
        this.stats.lastEventText = `兩跳 · ${reason} (${confPct}%)`;
        this.onVisionEvent({
          kind: 'double_bounce',
          action: winnerSide === 'left' ? 'left_score' : 'right_score',
          winnerSide,
          bounceSide: result.side,
          coverageMode: this.config.coverageMode,
          confidence,
          marginCm: result.marginCm,
          isBorderline: confidence < 0.72,
          reason,
          detail: `${reason}（信心 ${confPct}%），判定${winnerSide === 'left' ? '左方' : '右方'}贏得此球`,
          point: { x: impact.x, y: impact.y },
          snapshotDataUrl,
        });
      }
    } else if (!inCooldown) {
      this.lastBounce = {
        x: impact.x,
        y: impact.y,
        side: result.side,
        isIn: true,
        t: nowSec,
      };
      this.stats.lastEventText = `IN · ${result.side === 'left' ? '左區' : '右區'}第一跳 (${confPct}%)`;
    }
  }

  _processGestureZones(data, w, h, nowSec, dt) {
    const { gestureHoldSec, gestureCooldownSec, gestureSensitivity, gesturePixelDiff } = this.config;
    const bgR = this.bgR;
    const bgG = this.bgG;
    const bgB = this.bgB;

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
    const activeZones = this.getActiveGestureZones();
    const activeIds = new Set(activeZones.map((z) => z.id));

    for (const z of GESTURE_ZONES) {
      if (!activeIds.has(z.id)) {
        const st = this.gestureStates[z.id];
        st.active = false;
        st.holdElapsed = 0;
        st.progress = 0;
      }
    }

    for (const zone of activeZones) {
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
          for (const z of GESTURE_ZONES) {
            this.gestureStates[z.id].active = false;
            this.gestureStates[z.id].holdElapsed = 0;
            this.gestureStates[z.id].progress = 0;
          }

          this.stats.lastEventText = `手勢觸發 · ${zone.shortLabel}`;
          this.onVisionEvent({
            kind: 'gesture',
            action: zone.id,
            winnerSide: null,
            coverageMode: this.config.coverageMode,
            confidence: 0.95,
            isBorderline: false,
            reason: zone.label,
            detail: `偵測到正上方長按手勢（維持 ${gestureHoldSec.toFixed(1)} 秒）→ 復原上一步`,
          });
          break;
        }
      } else {
        st.active = false;
        st.holdElapsed = Math.max(0, st.holdElapsed - dt * 2.6);
        st.progress = Math.min(1, st.holdElapsed / Math.max(0.2, gestureHoldSec));
      }
    }
  }

  getGestureCooldownRemaining(nowSec = performance.now() / 1000) {
    return Math.max(0, this.gestureCooldownUntil - nowSec);
  }

  renderOverlay(ctx, width, height, options = {}) {
    const {
      leftTeamName = '藍隊',
      rightTeamName = '橘隊',
      leftColor = '#3b9eff',
      rightColor = '#ff7a2f',
      calibrationLocked = false,
      editInnerLines = false,
      activeHandle = null,
      eyedropperMode = false,
      showServiceHighlight = true,
      servingCourtSide = 'left',
      serviceParity = 'even',
      matchEnded = false,
    } = options;

    const nowSec = performance.now() / 1000;
    const coverageMode = this.config.coverageMode;
    const H = this._getHomography();
    ctx.clearRect(0, 0, width, height);

    if (this.config.showMask && this.config.ballTrackingEnabled) {
      ctx.save();
      ctx.globalAlpha = 0.72;
      ctx.drawImage(this.maskCanvas, 0, 0, width, height);
      ctx.restore();
    }

    // 1. Court 4-Corner Calibration Quad + Service Box Highlights + Adjustable Inner Lines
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
    ctx.fillStyle =
      coverageMode === 'left_half'
        ? 'rgba(59, 158, 255, 0.08)'
        : coverageMode === 'right_half'
          ? 'rgba(255, 122, 47, 0.08)'
          : 'rgba(200, 241, 53, 0.05)';
    ctx.fill();

    // Active Service Box & Cross-Court Target Box Highlighting
    if (showServiceHighlight && !matchEnded) {
      const { serverBox, targetBox } = getServiceHighlightPolygons(
        q,
        this.innerLines,
        coverageMode,
        servingCourtSide,
        serviceParity,
        H,
        this.config.netOffset
      );
      const serveColor = servingCourtSide === 'left' ? leftColor : rightColor;
      const drawHighlightQuad = (poly, fillStyle, strokeStyle, badgeText) => {
        if (!poly || poly.length !== 4) return;
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(poly[0].x * width, poly[0].y * height);
        ctx.lineTo(poly[1].x * width, poly[1].y * height);
        ctx.lineTo(poly[2].x * width, poly[2].y * height);
        ctx.lineTo(poly[3].x * width, poly[3].y * height);
        ctx.closePath();
        ctx.fillStyle = fillStyle;
        ctx.fill();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = strokeStyle;
        ctx.stroke();

        // High-contrast label pill at quad centroid
        const cx = ((poly[0].x + poly[1].x + poly[2].x + poly[3].x) / 4) * width;
        const cy = ((poly[0].y + poly[1].y + poly[2].y + poly[3].y) / 4) * height;
        ctx.font = '700 10.5px -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif';
        const tw = ctx.measureText(badgeText).width + 14;
        ctx.fillStyle = 'rgba(11, 18, 28, 0.82)';
        this._roundRect(ctx, cx - tw / 2, cy - 10, tw, 20, 6);
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = strokeStyle;
        ctx.stroke();
        ctx.fillStyle = '#f8fafc';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(badgeText, cx, cy + 0.5);
        ctx.restore();
      };

      drawHighlightQuad(
        serverBox,
        servingCourtSide === 'left' ? 'rgba(59, 158, 255, 0.18)' : 'rgba(255, 122, 47, 0.18)',
        serveColor,
        serviceParity === 'even' ? '發球位 · 偶' : '發球位 · 奇'
      );
      drawHighlightQuad(
        targetBox,
        'rgba(200, 241, 53, 0.16)',
        '#c8f135',
        '🎯 發球目標格'
      );
    }

    // Outer perimeter stroke
    ctx.beginPath();
    ctx.moveTo(pts.tl.x, pts.tl.y);
    ctx.lineTo(pts.tr.x, pts.tr.y);
    ctx.lineTo(pts.br.x, pts.br.y);
    ctx.lineTo(pts.bl.x, pts.bl.y);
    ctx.closePath();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = calibrationLocked ? 'rgba(200, 241, 53, 0.55)' : 'rgba(200, 241, 53, 0.92)';
    ctx.stroke();

    // Projective Adjustable Kitchen (NVZ) lines
    const kitchens = getKitchenLines(q, this.config.netOffset, coverageMode, H, this.innerLines);
    ctx.setLineDash(editInnerLines ? [7, 4] : [5, 6]);
    ctx.lineWidth = editInnerLines ? 2.2 : 1.5;
    for (const item of [
      { line: kitchens.left, color: editInnerLines ? 'rgba(56, 189, 248, 0.92)' : 'rgba(255, 255, 255, 0.42)' },
      { line: kitchens.right, color: editInnerLines ? 'rgba(251, 146, 60, 0.92)' : 'rgba(255, 255, 255, 0.42)' },
    ]) {
      if (!item.line) continue;
      ctx.strokeStyle = item.color;
      ctx.beginPath();
      ctx.moveTo(item.line.top.x * width, item.line.top.y * height);
      ctx.lineTo(item.line.bottom.x * width, item.line.bottom.y * height);
      ctx.stroke();
    }

    // Projective Adjustable Service Centerlines (Even/Odd divider)
    const serviceMids = getServiceCenterlines(q, this.config.netOffset, coverageMode, H, this.innerLines);
    ctx.setLineDash(editInnerLines ? [6, 4] : [4, 6]);
    ctx.lineWidth = editInnerLines ? 2.0 : 1.25;
    for (const item of [
      { line: serviceMids.left, color: editInnerLines ? 'rgba(147, 197, 253, 0.92)' : 'rgba(255, 255, 255, 0.30)' },
      { line: serviceMids.right, color: editInnerLines ? 'rgba(253, 186, 116, 0.92)' : 'rgba(255, 255, 255, 0.30)' },
    ]) {
      if (!item.line) continue;
      ctx.strokeStyle = item.color;
      ctx.beginPath();
      ctx.moveTo(item.line.start.x * width, item.line.start.y * height);
      ctx.lineTo(item.line.end.x * width, item.line.end.y * height);
      ctx.stroke();
    }

    // Projective Adjustable Net line
    const net = getNetMidline(q, this.config.netOffset, coverageMode, H, this.innerLines);
    ctx.setLineDash([8, 6]);
    ctx.lineWidth = editInnerLines ? 2.8 : coverageMode === 'full' ? 2.2 : 3.2;
    ctx.strokeStyle = editInnerLines ? '#ffffff' : coverageMode === 'full' ? 'rgba(255, 255, 255, 0.85)' : '#ffffff';
    ctx.beginPath();
    ctx.moveTo(net.top.x * width, net.top.y * height);
    ctx.lineTo(net.bottom.x * width, net.bottom.y * height);
    ctx.stroke();
    ctx.setLineDash([]);

    // Court side labels
    const labelY = Math.min(height - 14, Math.max(pts.bl.y, pts.br.y) - 12);
    ctx.font = '700 12px -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif';
    ctx.textAlign = 'center';

    if (coverageMode === 'full') {
      const leftCenterX =
        ((pts.tl.x + pts.bl.x) * 0.5 + (net.top.x * width + net.bottom.x * width) * 0.5) * 0.5;
      const rightCenterX =
        ((pts.tr.x + pts.br.x) * 0.5 + (net.top.x * width + net.bottom.x * width) * 0.5) * 0.5;
      ctx.fillStyle = leftColor;
      ctx.fillText(`◀ ${leftTeamName}`, leftCenterX, labelY);
      ctx.fillStyle = rightColor;
      ctx.fillText(`${rightTeamName} ▶`, rightCenterX, labelY);
    } else if (coverageMode === 'left_half') {
      const midX = (pts.tl.x + pts.tr.x + pts.bl.x + pts.br.x) * 0.25;
      ctx.fillStyle = leftColor;
      ctx.fillText(`🎯 左半場專責 · ${leftTeamName}（右側白虛線對準球網）`, midX, labelY);
      ctx.fillStyle = '#ffffff';
      ctx.fillText('球網 NET', (net.top.x + net.bottom.x) * 0.5 * width - 30, (net.top.y + net.bottom.y) * 0.5 * height);
    } else if (coverageMode === 'right_half') {
      const midX = (pts.tl.x + pts.tr.x + pts.bl.x + pts.br.x) * 0.25;
      ctx.fillStyle = rightColor;
      ctx.fillText(`🎯 右半場專責 · ${rightTeamName}（左側白虛線對準球網）`, midX, labelY);
      ctx.fillStyle = '#ffffff';
      ctx.fillText('球網 NET', (net.top.x + net.bottom.x) * 0.5 * width + 32, (net.top.y + net.bottom.y) * 0.5 * height);
    }

    if (!calibrationLocked) {
      // Outer 4-corner handles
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

      // Inner-Line Draggable Handles (only shown when editInnerLines mode is enabled!)
      if (editInnerLines) {
        const innerHandles = this.getInnerHandles();
        for (const ih of innerHandles) {
          const hx = ih.pt.x * width;
          const hy = ih.pt.y * height;
          const isHot = activeHandle === ih.key;
          const r = isHot ? 16 : 13;

          ctx.beginPath();
          ctx.arc(hx, hy, r, 0, Math.PI * 2);
          ctx.fillStyle = isHot ? ih.color : 'rgba(11, 18, 28, 0.9)';
          ctx.fill();
          ctx.lineWidth = 2.4;
          ctx.strokeStyle = ih.color;
          ctx.stroke();

          ctx.font = '700 9px -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = isHot ? '#0b121c' : '#f8fafc';
          ctx.fillText(ih.label, hx, hy + 0.5);
        }
      }
    }
    ctx.restore();

    // 2. Stage-2 High-Res ROI Window HUD + Ball Trajectory Trail
    if (this.config.ballTrackingEnabled) {
      if (this.activeRoiRect && this.framesSinceBall < 3) {
        const r = this.activeRoiRect;
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = 'rgba(200, 241, 53, 0.55)';
        ctx.strokeRect(r.x * width, r.y * height, r.w * width, r.h * height);
        ctx.setLineDash([]);
        ctx.font = '700 9px -apple-system, sans-serif';
        ctx.fillStyle = 'rgba(200, 241, 53, 0.85)';
        ctx.textAlign = 'left';
        ctx.fillText('HD-ROI', r.x * width + 4, r.y * height + 11);
        ctx.restore();
      }

      if (this.trail.length > 0) {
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
          ctx.strokeStyle = this.lastBall.stage === 'roi_hires' ? '#22c55e' : '#c8f135';
          ctx.stroke();

          ctx.beginPath();
          ctx.arc(bx, by, 3.5, 0, Math.PI * 2);
          ctx.fillStyle = '#ffffff';
          ctx.fill();
        }
        ctx.restore();
      }
    }

    // 3. Sub-Frame Bounce IN / OUT Call Markers
    for (const m of this.bounceMarkers) {
      const age = nowSec - m.t;
      const alpha = Math.max(0, 1 - age / 2.8);
      const mx = m.x * width;
      const my = m.y * height;
      const col = m.isIn ? `rgba(34, 197, 94, ${alpha.toFixed(2)})` : `rgba(239, 68, 68, ${alpha.toFixed(2)})`;

      ctx.save();
      const ringR = 10 + Math.min(26, age * 42);
      ctx.beginPath();
      ctx.arc(mx, my, ringR, 0, Math.PI * 2);
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = col;
      ctx.stroke();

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

      for (const zone of this.getActiveGestureZones()) {
        const st = this.gestureStates[zone.id];
        const zx = zone.rect.x * width;
        const zy = zone.rect.y * height;
        const zw = zone.rect.w * width;
        const zh = zone.rect.h * height;

        const zoneColor = zone.color;
        const title = '✋ 復原 Undo';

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

        ctx.font = '700 11px -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillStyle = inCooldown ? 'rgba(203, 213, 225, 0.7)' : '#f8fafc';
        ctx.fillText(title, zx + zw / 2, zy + 7);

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
