import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateBallBlob,
  predictNextBallPosition,
  analyzeBouncePhysics,
} from '../js/trajectory.js';

describe('Trajectory Physics, Circularity & Sub-Frame Bounce Solver', () => {
  it('accepts compact circular ball blobs and rejects elongated shirt/line glare blobs', () => {
    // Compact circular ball (~10x10 bounding box, 76 pixels)
    const ball = evaluateBallBlob({ mass: 76, width: 10, height: 10 });
    assert.equal(ball.valid, true);
    assert.ok(ball.circularity > 0.85);

    // Thin elongated glare / yellow court line (40x4)
    const glare = evaluateBallBlob({ mass: 120, width: 40, height: 4 });
    assert.equal(glare.valid, false);

    // Sparse scattered noise (30x30 bbox with only 35 pixels)
    const noise = evaluateBallBlob({ mass: 35, width: 30, height: 30 });
    assert.equal(noise.valid, false);

    // Oversized yellow jersey (> maxMass)
    const jersey = evaluateBallBlob({ mass: 1200, width: 40, height: 40 });
    assert.equal(jersey.valid, false);
  });

  it('predicts next ball position smoothly for high-res Stage-2 ROI placement', () => {
    const trail = [
      { x: 0.30, y: 0.40, t: 1.00 },
      { x: 0.33, y: 0.43, t: 1.033 },
    ];
    const pred = predictNextBallPosition(trail, 0.033, 0.8);
    assert.ok(pred.x > 0.35 && pred.x < 0.37, `Expected predicted x ~0.36, got ${pred.x}`);
    assert.ok(pred.y > 0.45 && pred.y < 0.48, `Expected predicted y ~0.46, got ${pred.y}`);
  });

  it('solves sub-frame bounce intersection accurately between discrete video frames', () => {
    // True impact happens at t = 1.05s, x = 0.65, y = 0.60 (between frame t=1.033 and t=1.066!)
    // Pre-bounce: vx = +0.50, vy = +0.60 (falling)
    // Post-bounce: vx = +0.42 (same direction, slight friction), vy = -0.40 (rebounding)
    const falling = [
      { x: 0.65 - 0.50 * 0.05, y: 0.60 - 0.60 * 0.05, t: 1.00, circularity: 0.88 },
      { x: 0.65 - 0.50 * 0.017, y: 0.60 - 0.60 * 0.017, t: 1.033, circularity: 0.86 },
    ];
    const rising = [
      { x: 0.65 + 0.42 * 0.016, y: 0.60 - 0.40 * 0.016, t: 1.066, circularity: 0.85 },
      { x: 0.65 + 0.42 * 0.049, y: 0.60 - 0.40 * 0.049, t: 1.099, circularity: 0.87 },
    ];

    const res = analyzeBouncePhysics(falling, rising);
    assert.equal(res.isGroundBounce, true);
    assert.equal(res.isPaddleHit, false);
    assert.ok(Math.abs(res.impact.x - 0.65) < 0.005, `Expected x ~0.65, got ${res.impact.x}`);
    assert.ok(Math.abs(res.impact.y - 0.60) < 0.005, `Expected y ~0.60, got ${res.impact.y}`);
    assert.ok(Math.abs(res.impact.t - 1.05) < 0.005, `Expected t ~1.05, got ${res.impact.t}`);
    assert.ok(res.confidence >= 0.85, `Expected high confidence >= 0.85, got ${res.confidence}`);
  });

  it('rejects paddle volley/return when horizontal direction vx reverses', () => {
    // Ball approaches right player (vx = +0.60, vy = +0.35), player volleys it back left (vx = -0.65, vy = -0.35)
    const falling = [
      { x: 0.70, y: 0.50, t: 2.00 },
      { x: 0.72, y: 0.512, t: 2.033 },
    ];
    const rising = [
      { x: 0.71, y: 0.508, t: 2.066 },
      { x: 0.688, y: 0.496, t: 2.099 },
    ];

    const res = analyzeBouncePhysics(falling, rising);
    assert.equal(res.isGroundBounce, false);
    assert.equal(res.isPaddleHit, true);
    assert.equal(res.reason, 'horizontal_reversal_paddle_hit');
  });

  it('rejects upward paddle smash/lob when outgoing speed spikes sharply above incoming speed', () => {
    const falling = [
      { x: 0.50, y: 0.50, t: 3.00 },
      { x: 0.505, y: 0.51, t: 3.033 },
    ];
    // Sudden explosive upward smash (speed spikes > 2x)
    const rising = [
      { x: 0.51, y: 0.50, t: 3.066 },
      { x: 0.54, y: 0.43, t: 3.099 },
    ];

    const res = analyzeBouncePhysics(falling, rising);
    assert.equal(res.isGroundBounce, false);
    assert.equal(res.isPaddleHit, true);
  });
});
