/**
 * PickleVision Virtual Court Simulator
 * Renders a realistic broadcast-angle pickleball court (Full Court, Left Half-Court, or Right Half-Court),
 * animated optic yellow-green ball physics, and raised-hand gestures feeding directly into VisionEngine.
 */

import {
  getDefaultQuadForCoverage,
  getKitchenLines,
  getServiceCenterlines,
} from './geometry.js';
import { GESTURE_ZONES } from './vision-engine.js';

export class CourtSimulator {
  constructor(width = 640, height = 360) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.ctx = this.canvas.getContext('2d');
    this.width = width;
    this.height = height;

    this.coverageMode = 'full'; // 'full' | 'left_half' | 'right_half'
    this.activeBall = null;
    this.activeGesture = null;
    this.autoDemo = false;
    this.nextAutoAt = 0;
    this.autoStep = 0;
    this.lastTime = 0;
  }

  setCoverageMode(mode) {
    this.coverageMode = mode === 'left_half' || mode === 'right_half' ? mode : 'full';
    this.activeBall = null;
    this.activeGesture = null;
  }

  triggerBallScenario(type) {
    this.activeGesture = null;
    const mode = this.coverageMode;

    if (mode === 'left_half') {
      // Zoomed-in Left Half-Court: Net is on right edge (~0.90), Left baseline is at (~0.10)
      if (type === 'double_bounce_left' || type === 'double_bounce_right') {
        this.activeBall = {
          elapsed: 0,
          segments: [
            { x0: 0.96, y0: 0.54, x1: 0.44, y1: 0.58, peakLift: 0.24, duration: 0.64 },
            { x0: 0.44, y0: 0.58, x1: 0.25, y1: 0.65, peakLift: 0.14, duration: 0.5 },
            { x0: 0.25, y0: 0.65, x1: 0.14, y1: 0.69, peakLift: 0.08, duration: 0.36 },
          ],
        };
      } else {
        // Long shot landing OUT past left baseline (x=0.04)
        this.activeBall = {
          elapsed: 0,
          segments: [
            { x0: 0.94, y0: 0.54, x1: 0.035, y1: 0.56, peakLift: 0.23, duration: 0.64 },
            { x0: 0.035, y0: 0.56, x1: 0.005, y1: 0.60, peakLift: 0.11, duration: 0.34 },
          ],
        };
      }
      return;
    }

    if (mode === 'right_half') {
      // Zoomed-in Right Half-Court: Net is on left edge (~0.10), Right baseline is at (~0.90)
      if (type === 'double_bounce_right' || type === 'double_bounce_left') {
        this.activeBall = {
          elapsed: 0,
          segments: [
            { x0: 0.04, y0: 0.54, x1: 0.56, y1: 0.58, peakLift: 0.24, duration: 0.64 },
            { x0: 0.56, y0: 0.58, x1: 0.75, y1: 0.65, peakLift: 0.14, duration: 0.5 },
            { x0: 0.75, y0: 0.65, x1: 0.86, y1: 0.69, peakLift: 0.08, duration: 0.36 },
          ],
        };
      } else {
        // Long shot landing OUT past right baseline (x=0.965)
        this.activeBall = {
          elapsed: 0,
          segments: [
            { x0: 0.06, y0: 0.54, x1: 0.965, y1: 0.56, peakLift: 0.23, duration: 0.64 },
            { x0: 0.965, y0: 0.56, x1: 0.995, y1: 0.60, peakLift: 0.11, duration: 0.34 },
          ],
        };
      }
      return;
    }

    // Full-court scenarios
    if (type === 'double_bounce_right') {
      this.activeBall = {
        elapsed: 0,
        segments: [
          { x0: 0.24, y0: 0.56, x1: 0.67, y1: 0.60, peakLift: 0.24, duration: 0.68 },
          { x0: 0.67, y0: 0.60, x1: 0.80, y1: 0.66, peakLift: 0.14, duration: 0.52 },
          { x0: 0.80, y0: 0.66, x1: 0.90, y1: 0.70, peakLift: 0.08, duration: 0.38 },
        ],
      };
    } else if (type === 'double_bounce_left') {
      this.activeBall = {
        elapsed: 0,
        segments: [
          { x0: 0.76, y0: 0.56, x1: 0.33, y1: 0.60, peakLift: 0.24, duration: 0.68 },
          { x0: 0.33, y0: 0.60, x1: 0.20, y1: 0.66, peakLift: 0.14, duration: 0.52 },
          { x0: 0.20, y0: 0.66, x1: 0.10, y1: 0.70, peakLift: 0.08, duration: 0.38 },
        ],
      };
    } else if (type === 'out_right') {
      this.activeBall = {
        elapsed: 0,
        segments: [
          { x0: 0.24, y0: 0.59, x1: 0.945, y1: 0.56, peakLift: 0.22, duration: 0.66 },
          { x0: 0.945, y0: 0.56, x1: 0.985, y1: 0.59, peakLift: 0.09, duration: 0.34 },
        ],
      };
    } else if (type === 'out_left') {
      this.activeBall = {
        elapsed: 0,
        segments: [
          { x0: 0.76, y0: 0.59, x1: 0.055, y1: 0.56, peakLift: 0.22, duration: 0.66 },
          { x0: 0.055, y0: 0.56, x1: 0.015, y1: 0.59, peakLift: 0.09, duration: 0.34 },
        ],
      };
    }
  }

  triggerGestureScenario(zoneId, holdSec = 1.45) {
    this.activeBall = null;
    this.activeGesture = {
      zoneId,
      elapsed: 0,
      duration: Math.max(1.35, holdSec + 0.32),
    };
  }

  setAutoDemo(enabled) {
    this.autoDemo = Boolean(enabled);
    this.nextAutoAt = performance.now() / 1000 + 0.6;
  }

  step(nowMs = performance.now()) {
    const nowSec = nowMs / 1000;
    const dt = this.lastTime > 0 ? Math.min(0.08, (nowMs - this.lastTime) / 1000) : 1 / 30;
    this.lastTime = nowMs;

    if (this.autoDemo && !this.activeBall && !this.activeGesture && nowSec >= this.nextAutoAt) {
      const sequence =
        this.coverageMode === 'left_half'
          ? [
              () => this.triggerBallScenario('double_bounce_left'),
              () => this.triggerBallScenario('out_left'),
            ]
          : this.coverageMode === 'right_half'
            ? [
                () => this.triggerBallScenario('double_bounce_right'),
                () => this.triggerBallScenario('out_right'),
              ]
            : [
                () => this.triggerBallScenario('double_bounce_right'),
                () => this.triggerBallScenario('out_left'),
                () => this.triggerBallScenario('double_bounce_left'),
                () => this.triggerBallScenario('out_right'),
              ];
      sequence[this.autoStep % sequence.length]();
      this.autoStep += 1;
      this.nextAutoAt = nowSec + 4.4;
    }

    this._renderCourtBase();

    if (this.activeBall) {
      this._stepAndDrawBall(dt);
    }

    if (this.activeGesture) {
      this._stepAndDrawGesture(dt);
    }

    return this.canvas;
  }

  _renderCourtBase() {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const mode = this.coverageMode;
    const q = getDefaultQuadForCoverage(mode);

    const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
    bgGrad.addColorStop(0, '#132030');
    bgGrad.addColorStop(0.32, '#1a2c40');
    bgGrad.addColorStop(1, '#1d3247');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = '#0e1824';
    ctx.fillRect(0, 0, w, h * 0.26);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, h * 0.26);
    ctx.lineTo(w, h * 0.26);
    ctx.stroke();

    const tl = { x: q.tl.x * w, y: q.tl.y * h };
    const tr = { x: q.tr.x * w, y: q.tr.y * h };
    const br = { x: q.br.x * w, y: q.br.y * h };
    const bl = { x: q.bl.x * w, y: q.bl.y * h };
    const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

    // Playing surface
    ctx.beginPath();
    ctx.moveTo(tl.x, tl.y);
    ctx.lineTo(tr.x, tr.y);
    ctx.lineTo(br.x, br.y);
    ctx.lineTo(bl.x, bl.y);
    ctx.closePath();
    ctx.fillStyle = '#256099';
    ctx.fill();

    // Non-Volley Zone (Kitchen) & Service Centerlines (true projective alignment)
    const kitchens = getKitchenLines(q, 0, mode);
    const serviceMids = getServiceCenterlines(q, 0, mode);
    const pt = (p) => ({ x: p.x * w, y: p.y * h });

    if (mode === 'full') {
      const kLTop = pt(kitchens.left.top);
      const kLBot = pt(kitchens.left.bottom);
      const kRTop = pt(kitchens.right.top);
      const kRBot = pt(kitchens.right.bottom);

      ctx.beginPath();
      ctx.moveTo(kLTop.x, kLTop.y);
      ctx.lineTo(kRTop.x, kRTop.y);
      ctx.lineTo(kRBot.x, kRBot.y);
      ctx.lineTo(kLBot.x, kLBot.y);
      ctx.closePath();
      ctx.fillStyle = '#1d4d7c';
      ctx.fill();

      ctx.strokeStyle = 'rgba(241, 245, 249, 0.9)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(kLTop.x, kLTop.y);
      ctx.lineTo(kLBot.x, kLBot.y);
      ctx.moveTo(kRTop.x, kRTop.y);
      ctx.lineTo(kRBot.x, kRBot.y);
      const sL0 = pt(serviceMids.left.start);
      const sL1 = pt(serviceMids.left.end);
      const sR0 = pt(serviceMids.right.start);
      const sR1 = pt(serviceMids.right.end);
      ctx.moveTo(sL0.x, sL0.y);
      ctx.lineTo(sL1.x, sL1.y);
      ctx.moveTo(sR0.x, sR0.y);
      ctx.lineTo(sR1.x, sR1.y);
      ctx.stroke();
    } else if (mode === 'left_half') {
      const kTop = pt(kitchens.left.top);
      const kBot = pt(kitchens.left.bottom);
      ctx.beginPath();
      ctx.moveTo(kTop.x, kTop.y);
      ctx.lineTo(tr.x, tr.y);
      ctx.lineTo(br.x, br.y);
      ctx.lineTo(kBot.x, kBot.y);
      ctx.closePath();
      ctx.fillStyle = '#1d4d7c';
      ctx.fill();

      ctx.strokeStyle = 'rgba(241, 245, 249, 0.9)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(kTop.x, kTop.y);
      ctx.lineTo(kBot.x, kBot.y);
      const sL0 = pt(serviceMids.left.start);
      const sL1 = pt(serviceMids.left.end);
      ctx.moveTo(sL0.x, sL0.y);
      ctx.lineTo(sL1.x, sL1.y);
      ctx.stroke();
    } else if (mode === 'right_half') {
      const kTop = pt(kitchens.right.top);
      const kBot = pt(kitchens.right.bottom);
      ctx.beginPath();
      ctx.moveTo(tl.x, tl.y);
      ctx.lineTo(kTop.x, kTop.y);
      ctx.lineTo(kBot.x, kBot.y);
      ctx.lineTo(bl.x, bl.y);
      ctx.closePath();
      ctx.fillStyle = '#1d4d7c';
      ctx.fill();

      ctx.strokeStyle = 'rgba(241, 245, 249, 0.9)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(kTop.x, kTop.y);
      ctx.lineTo(kBot.x, kBot.y);
      const sR0 = pt(serviceMids.right.start);
      const sR1 = pt(serviceMids.right.end);
      ctx.moveTo(sR0.x, sR0.y);
      ctx.lineTo(sR1.x, sR1.y);
      ctx.stroke();
    }

    // Perimeter lines
    ctx.strokeStyle = 'rgba(241, 245, 249, 0.92)';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(tl.x, tl.y);
    ctx.lineTo(tr.x, tr.y);
    ctx.lineTo(br.x, br.y);
    ctx.lineTo(bl.x, bl.y);
    ctx.closePath();
    ctx.stroke();

    // Net band
    const netTop = mode === 'left_half' ? tr : mode === 'right_half' ? tl : lerp(tl, tr, 0.5);
    const netBot = mode === 'left_half' ? br : mode === 'right_half' ? bl : lerp(bl, br, 0.5);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    ctx.moveTo(netTop.x, netTop.y - 16);
    ctx.lineTo(netBot.x, netBot.y - 12);
    ctx.stroke();

    ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.beginPath();
    ctx.moveTo(netTop.x, netTop.y - 16);
    ctx.lineTo(netBot.x, netBot.y - 12);
    ctx.lineTo(netBot.x, netBot.y);
    ctx.lineTo(netTop.x, netTop.y);
    ctx.closePath();
    ctx.fill();
  }

  _stepAndDrawBall(dt) {
    const ball = this.activeBall;
    ball.elapsed += dt;

    let acc = 0;
    let seg = null;
    let localT = 0;
    for (const s of ball.segments) {
      if (ball.elapsed <= acc + s.duration) {
        seg = s;
        localT = (ball.elapsed - acc) / s.duration;
        break;
      }
      acc += s.duration;
    }

    if (!seg) {
      this.activeBall = null;
      return;
    }

    const groundX = seg.x0 + (seg.x1 - seg.x0) * localT;
    const groundY = seg.y0 + (seg.y1 - seg.y0) * localT;
    const arcLift = 4 * localT * (1 - localT) * seg.peakLift;
    const ballX = groundX * this.width;
    const ballY = (groundY - arcLift) * this.height;

    const ctx = this.ctx;
    const shadowScale = Math.max(0.45, 1 - arcLift * 2.2);
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(
      groundX * this.width,
      groundY * this.height + 3,
      9 * shadowScale,
      4.5 * shadowScale,
      0,
      0,
      Math.PI * 2
    );
    ctx.fillStyle = 'rgba(0, 0, 0, 0.38)';
    ctx.fill();

    const radius = (this.coverageMode === 'full' ? 8.5 : 10) + (groundY - 0.3) * 4;
    const grad = ctx.createRadialGradient(ballX - 2.5, ballY - 2.5, 1.5, ballX, ballY, radius);
    grad.addColorStop(0, '#ecff66');
    grad.addColorStop(0.65, '#ccf52e');
    grad.addColorStop(1, '#9fc710');

    ctx.beginPath();
    ctx.arc(ballX, ballY, radius, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.restore();
  }

  _stepAndDrawGesture(dt) {
    const g = this.activeGesture;
    g.elapsed += dt;
    if (g.elapsed >= g.duration) {
      this.activeGesture = null;
      return;
    }

    const zone = GESTURE_ZONES.find((z) => z.id === g.zoneId);
    if (!zone) return;

    const w = this.width;
    const h = this.height;
    const zx = (zone.rect.x + zone.rect.w * 0.5) * w;
    const zy = (zone.rect.y + zone.rect.h * 0.55) * h;

    const enter = Math.min(1, g.elapsed / 0.16);
    const exit = Math.min(1, (g.duration - g.elapsed) / 0.16);
    const lift = Math.min(enter, exit);
    const yOffset = (1 - lift) * 65;

    const ctx = this.ctx;
    ctx.save();
    ctx.translate(zx, zy + yOffset);

    ctx.fillStyle = '#f5d0b5';
    ctx.beginPath();
    ctx.roundRect(-14, 4, 28, 56, 10);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(0, -4, 22, 0, Math.PI * 2);
    ctx.fill();
    for (let i = -2; i <= 2; i++) {
      ctx.beginPath();
      ctx.roundRect(i * 9 - 3.5, -36 + Math.abs(i) * 3, 7, 26, 4);
      ctx.fill();
    }
    ctx.restore();
  }
}
