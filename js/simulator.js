/**
 * PickleVision Virtual Court Simulator
 * Renders a realistic broadcast-angle pickleball court, animated optic yellow-green ball physics,
 * and animated raised-hand player gestures onto a Canvas that feeds directly into VisionEngine.
 */

import { DEFAULT_COURT_QUAD } from './geometry.js';
import { GESTURE_ZONES } from './vision-engine.js';

export class CourtSimulator {
  constructor(width = 640, height = 360) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.ctx = this.canvas.getContext('2d');
    this.width = width;
    this.height = height;

    this.activeBall = null;
    this.activeGesture = null;
    this.autoDemo = false;
    this.nextAutoAt = 0;
    this.autoStep = 0;
    this.lastTime = 0;
  }

  /**
   * Trigger a realistic ball trajectory scenario.
   * Types:
   * - 'double_bounce_right': Left hits IN to right court -> bounces twice on right court (Left wins)
   * - 'double_bounce_left':  Right hits IN to left court -> bounces twice on left court (Right wins)
   * - 'out_right':           Left hits long OUT past right baseline (Right wins)
   * - 'out_left':            Right hits long OUT past left baseline (Left wins)
   */
  triggerBallScenario(type) {
    this.activeGesture = null;
    const q = DEFAULT_COURT_QUAD;
    const courtMidY = (q.tl.y + q.bl.y) * 0.52;

    if (type === 'double_bounce_right') {
      this.activeBall = {
        elapsed: 0,
        // Piecewise parabolic segments: [launch -> bounce1 -> bounce2 -> roll-out]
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
          { x0: 0.24, y0: courtMidY, x1: 0.965, y1: 0.56, peakLift: 0.22, duration: 0.66 },
          { x0: 0.965, y0: 0.56, x1: 0.995, y1: 0.60, peakLift: 0.11, duration: 0.35 },
        ],
      };
    } else if (type === 'out_left') {
      this.activeBall = {
        elapsed: 0,
        segments: [
          { x0: 0.76, y0: courtMidY, x1: 0.035, y1: 0.56, peakLift: 0.22, duration: 0.66 },
          { x0: 0.035, y0: 0.56, x1: 0.005, y1: 0.60, peakLift: 0.11, duration: 0.35 },
        ],
      };
    }
  }

  /**
   * Trigger a raised hand inside one of the 3 gesture ROI zones ('left_score', 'right_score', 'undo').
   */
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
      const sequence = [
        () => this.triggerBallScenario('double_bounce_right'),
        () => this.triggerBallScenario('out_left'),
        () => this.triggerBallScenario('double_bounce_left'),
        () => this.triggerBallScenario('out_right'),
        () => this.triggerGestureScenario('left_score', 1.45),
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
    const q = DEFAULT_COURT_QUAD;

    // Stadium dark concrete outer surround
    const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
    bgGrad.addColorStop(0, '#132030');
    bgGrad.addColorStop(0.32, '#1a2c40');
    bgGrad.addColorStop(1, '#1d3247');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // Subtle stadium wall horizon
    ctx.fillStyle = '#0e1824';
    ctx.fillRect(0, 0, w, h * 0.27);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, h * 0.27);
    ctx.lineTo(w, h * 0.27);
    ctx.stroke();

    // Official US Open style blue court playing surface inside quad
    const tl = { x: q.tl.x * w, y: q.tl.y * h };
    const tr = { x: q.tr.x * w, y: q.tr.y * h };
    const br = { x: q.br.x * w, y: q.br.y * h };
    const bl = { x: q.bl.x * w, y: q.bl.y * h };

    ctx.beginPath();
    ctx.moveTo(tl.x, tl.y);
    ctx.lineTo(tr.x, tr.y);
    ctx.lineTo(br.x, br.y);
    ctx.lineTo(bl.x, bl.y);
    ctx.closePath();
    ctx.fillStyle = '#256099';
    ctx.fill();

    // Non-Volley Zone (Kitchen) slightly deeper teal-blue
    const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    const kLTop = lerp(tl, tr, 0.34);
    const kRTop = lerp(tl, tr, 0.66);
    const kRBot = lerp(bl, br, 0.66);
    const kLBot = lerp(bl, br, 0.34);

    ctx.beginPath();
    ctx.moveTo(kLTop.x, kLTop.y);
    ctx.lineTo(kRTop.x, kRTop.y);
    ctx.lineTo(kRBot.x, kRBot.y);
    ctx.lineTo(kLBot.x, kLBot.y);
    ctx.closePath();
    ctx.fillStyle = '#1d4d7c';
    ctx.fill();

    // Crisp white court lines
    ctx.strokeStyle = 'rgba(241, 245, 249, 0.9)';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(tl.x, tl.y);
    ctx.lineTo(tr.x, tr.y);
    ctx.lineTo(br.x, br.y);
    ctx.lineTo(bl.x, bl.y);
    ctx.closePath();
    ctx.stroke();

    // Kitchen lines
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(kLTop.x, kLTop.y);
    ctx.lineTo(kLBot.x, kLBot.y);
    ctx.moveTo(kRTop.x, kRTop.y);
    ctx.lineTo(kRBot.x, kRBot.y);
    ctx.stroke();

    // Centerline dividing even/odd service boxes
    const midL = lerp(tl, bl, 0.5);
    const midKL = lerp(kLTop, kLBot, 0.5);
    const midKR = lerp(kRTop, kRBot, 0.5);
    const midR = lerp(tr, br, 0.5);
    ctx.beginPath();
    ctx.moveTo(midL.x, midL.y);
    ctx.lineTo(midKL.x, midKL.y);
    ctx.moveTo(midKR.x, midKR.y);
    ctx.lineTo(midR.x, midR.y);
    ctx.stroke();

    // Net band in center
    const netTop = lerp(tl, tr, 0.5);
    const netBot = lerp(bl, br, 0.5);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(netTop.x, netTop.y - 16);
    ctx.lineTo(netBot.x, netBot.y - 12);
    ctx.stroke();

    ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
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
    // Smooth parabolic arc height: 4 * t * (1 - t) peaks at 1.0 when t=0.5
    const arcLift = 4 * localT * (1 - localT) * seg.peakLift;
    const ballX = groundX * this.width;
    const ballY = (groundY - arcLift) * this.height;

    const ctx = this.ctx;
    // Ground shadow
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

    // Optic neon yellow-green pickleball (#ccf530 -> Hue ~72°, Sat ~80%, Val ~96%)
    const radius = 8.5 + (groundY - 0.3) * 4;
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

    // Smooth raise-in and lower-out motion
    const enter = Math.min(1, g.elapsed / 0.16);
    const exit = Math.min(1, (g.duration - g.elapsed) / 0.16);
    const lift = Math.min(enter, exit);
    const yOffset = (1 - lift) * 65;

    const ctx = this.ctx;
    ctx.save();
    ctx.translate(zx, zy + yOffset);

    // Draw high-contrast raised arm + open hand/paddle silhouette so background subtraction triggers genuinely
    ctx.fillStyle = '#f5d0b5';
    // Forearm
    ctx.beginPath();
    ctx.roundRect(-14, 4, 28, 56, 10);
    ctx.fill();
    // Palm
    ctx.beginPath();
    ctx.arc(0, -4, 22, 0, Math.PI * 2);
    ctx.fill();
    // Fingers
    for (let i = -2; i <= 2; i++) {
      ctx.beginPath();
      ctx.roundRect(i * 9 - 3.5, -36 + Math.abs(i) * 3, 7, 26, 4);
      ctx.fill();
    }
    ctx.restore();
  }
}
