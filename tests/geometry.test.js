import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_COURT_QUAD,
  isPointInCourt,
  getPointCourtSide,
  classifyBounce,
  rgbToHsv,
  hueDistance,
} from '../js/geometry.js';

describe('Court Geometry & Bounce Classification', () => {
  it('classifies center points as IN and exterior points as OUT', () => {
    assert.equal(isPointInCourt({ x: 0.5, y: 0.6 }, DEFAULT_COURT_QUAD), true);
    assert.equal(isPointInCourt({ x: 0.3, y: 0.55 }, DEFAULT_COURT_QUAD), true);
    assert.equal(isPointInCourt({ x: 0.7, y: 0.55 }, DEFAULT_COURT_QUAD), true);

    // Clearly outside top, left, right, bottom
    assert.equal(isPointInCourt({ x: 0.5, y: 0.15 }, DEFAULT_COURT_QUAD), false);
    assert.equal(isPointInCourt({ x: 0.02, y: 0.6 }, DEFAULT_COURT_QUAD), false);
    assert.equal(isPointInCourt({ x: 0.98, y: 0.6 }, DEFAULT_COURT_QUAD), false);
    assert.equal(isPointInCourt({ x: 0.5, y: 0.96 }, DEFAULT_COURT_QUAD), false);
  });

  it('treats ball touching the boundary line as IN (official pickleball rule)', () => {
    // Point directly on top baseline (y = 0.30, x = 0.50)
    assert.equal(isPointInCourt({ x: 0.5, y: 0.30 }, DEFAULT_COURT_QUAD), true);
    // Slightly outside within line tolerance
    assert.equal(isPointInCourt({ x: 0.5, y: 0.298 }, DEFAULT_COURT_QUAD), true);
  });

  it('determines left and right court side across perspective trapezoid net line', () => {
    assert.equal(getPointCourtSide({ x: 0.35, y: 0.6 }, DEFAULT_COURT_QUAD), 'left');
    assert.equal(getPointCourtSide({ x: 0.65, y: 0.6 }, DEFAULT_COURT_QUAD), 'right');

    // With shifted net line offset (+0.1 -> net at 0.6)
    assert.equal(getPointCourtSide({ x: 0.55, y: 0.6 }, DEFAULT_COURT_QUAD, 0.1), 'left');
    assert.equal(getPointCourtSide({ x: 0.65, y: 0.6 }, DEFAULT_COURT_QUAD, 0.1), 'right');
  });

  it('classifies IN, valid OUT near court, and far-away ignored noise', () => {
    const inside = classifyBounce({ x: 0.7, y: 0.6 }, DEFAULT_COURT_QUAD);
    assert.equal(inside.isIn, true);
    assert.equal(inside.isOut, false);
    assert.equal(inside.side, 'right');

    const nearOut = classifyBounce({ x: 0.96, y: 0.55 }, DEFAULT_COURT_QUAD);
    assert.equal(nearOut.isIn, false);
    assert.equal(nearOut.isOut, true);
    assert.equal(nearOut.ignored, false);
    assert.equal(nearOut.side, 'right');

    const farNoise = classifyBounce({ x: 0.5, y: 0.01 }, DEFAULT_COURT_QUAD, 0, 0.20);
    assert.equal(farNoise.isIn, false);
    assert.equal(farNoise.isOut, false);
    assert.equal(farNoise.ignored, true);
  });

  it('converts optic yellow-green pickleball RGB to expected HSV range', () => {
    const hsv = rgbToHsv(208, 245, 48); // Optic lime-yellow pickleball
    assert.ok(hsv.h >= 65 && hsv.h <= 80, `Expected hue ~71, got ${hsv.h}`);
    assert.ok(hsv.s >= 0.75, `Expected high saturation, got ${hsv.s}`);
    assert.ok(hsv.v >= 0.9, `Expected high value, got ${hsv.v}`);

    assert.equal(hueDistance(355, 5), 10);
    assert.equal(hueDistance(70, 90), 20);
  });
});
