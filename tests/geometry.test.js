import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_COURT_QUAD,
  getDefaultQuadForCoverage,
  getDefaultInnerLines,
  getInnerLineHandles,
  updateInnerLineFromScreen,
  getServiceHighlightPolygons,
  buildCourtHomography,
  applyHomography,
  screenToCourtMetric,
  isPointInCourt,
  getPointCourtSide,
  classifyBounce,
  rgbToHsv,
  hueDistance,
} from '../js/geometry.js';

describe('Court Geometry, Projective Homography & Bounce Classification', () => {
  it('solves 3x3 Projective Homography accurately across trapezoid corners and round-trips', () => {
    const H = buildCourtHomography(DEFAULT_COURT_QUAD);
    assert.ok(H.screenToCourt, 'screenToCourt matrix should be non-null');
    assert.ok(H.courtToScreen, 'courtToScreen matrix should be non-null');

    // Corners must map to exact unit square vertices (0,0), (1,0), (1,1), (0,1)
    const tl = applyHomography(H.screenToCourt, DEFAULT_COURT_QUAD.tl);
    const br = applyHomography(H.screenToCourt, DEFAULT_COURT_QUAD.br);
    assert.ok(Math.abs(tl.x - 0) < 1e-6 && Math.abs(tl.y - 0) < 1e-6);
    assert.ok(Math.abs(br.x - 1) < 1e-6 && Math.abs(br.y - 1) < 1e-6);

    // Project center of court (0.5, 0.5) to screen and back -> exact round-trip
    const screenMid = applyHomography(H.courtToScreen, { x: 0.5, y: 0.5 });
    const uvBack = applyHomography(H.screenToCourt, screenMid);
    assert.ok(Math.abs(uvBack.x - 0.5) < 1e-6);
    assert.ok(Math.abs(uvBack.y - 0.5) < 1e-6);

    // Because of perspective trapezoid (narrower top, wider bottom), true projective midline y > linear midpoint (0.59)
    const metric = screenToCourtMetric(screenMid, DEFAULT_COURT_QUAD, 'full', H);
    assert.ok(Math.abs(metric.xCm - 1341.12 / 2) < 0.5);
    assert.ok(Math.abs(metric.yCm - 609.6 / 2) < 0.5);
  });

  it('classifies center points as IN and exterior points as OUT with physical cm margins', () => {
    assert.equal(isPointInCourt({ x: 0.5, y: 0.6 }, DEFAULT_COURT_QUAD), true);
    assert.equal(isPointInCourt({ x: 0.5, y: 0.15 }, DEFAULT_COURT_QUAD), false);

    const inside = classifyBounce({ x: 0.7, y: 0.6 }, DEFAULT_COURT_QUAD);
    assert.equal(inside.isIn, true);
    assert.equal(inside.isOut, false);
    assert.equal(inside.side, 'right');
    assert.ok(inside.marginCm > 50, `Expected deep inside margin > 50cm, got ${inside.marginCm}`);

    const nearOut = classifyBounce({ x: 0.96, y: 0.55 }, DEFAULT_COURT_QUAD);
    assert.equal(nearOut.isIn, false);
    assert.equal(nearOut.isOut, true);
    assert.equal(nearOut.side, 'right');
    assert.ok(nearOut.marginCm < -5, `Expected negative OUT marginCm, got ${nearOut.marginCm}`);
  });

  it('treats ball touching the boundary line within ball radius tolerance as IN', () => {
    const H = buildCourtHomography(DEFAULT_COURT_QUAD);
    // Project a point 2cm outside the right baseline -> still touches line (tolerance 4.2cm) -> IN
    const uLine = 1 + 2 / 1341.12;
    const screenPt = applyHomography(H.courtToScreen, { x: uLine, y: 0.5 });
    const res = classifyBounce(screenPt, DEFAULT_COURT_QUAD, 0, 0.25, 'full', H);
    assert.equal(res.isIn, true);

    // Project a point 15cm outside the right baseline -> clearly OUT
    const uOut = 1 + 15 / 1341.12;
    const screenOut = applyHomography(H.courtToScreen, { x: uOut, y: 0.5 });
    const resOut = classifyBounce(screenOut, DEFAULT_COURT_QUAD, 0, 0.25, 'full', H);
    assert.equal(resOut.isIn, false);
    assert.equal(resOut.isOut, true);
    assert.ok(resOut.marginCm <= -13 && resOut.marginCm >= -17, `Expected ~ -15cm, got ${resOut.marginCm}`);
  });

  it('determines left and right court side across perspective trapezoid net line', () => {
    assert.equal(getPointCourtSide({ x: 0.35, y: 0.6 }, DEFAULT_COURT_QUAD), 'left');
    assert.equal(getPointCourtSide({ x: 0.65, y: 0.6 }, DEFAULT_COURT_QUAD), 'right');
    assert.equal(getPointCourtSide({ x: 0.55, y: 0.6 }, DEFAULT_COURT_QUAD, 0.1), 'left');
    assert.equal(getPointCourtSide({ x: 0.65, y: 0.6 }, DEFAULT_COURT_QUAD, 0.1), 'right');
  });

  it('supports left_half and right_half split-court modes and ignores across-net bounces', () => {
    const leftQuad = getDefaultQuadForCoverage('left_half');
    assert.equal(classifyBounce({ x: 0.5, y: 0.55 }, leftQuad, 0, 0.25, 'left_half').isIn, true);
    assert.equal(classifyBounce({ x: 0.03, y: 0.55 }, leftQuad, 0, 0.25, 'left_half').isOut, true);
    const acrossLeft = classifyBounce({ x: 0.96, y: 0.55 }, leftQuad, 0, 0.25, 'left_half');
    assert.equal(acrossLeft.ignored, true);
    assert.equal(acrossLeft.acrossNet, true);

    const rightQuad = getDefaultQuadForCoverage('right_half');
    assert.equal(classifyBounce({ x: 0.5, y: 0.55 }, rightQuad, 0, 0.25, 'right_half').isIn, true);
    assert.equal(classifyBounce({ x: 0.97, y: 0.55 }, rightQuad, 0, 0.25, 'right_half').isOut, true);
    const acrossRight = classifyBounce({ x: 0.04, y: 0.55 }, rightQuad, 0, 0.25, 'right_half');
    assert.equal(acrossRight.ignored, true);
    assert.equal(acrossRight.acrossNet, true);
  });

  it('supports adjustable inner lines (angled net, custom kitchens, service centerlines) and detects NVZ kitchen bounces', () => {
    const H = buildCourtHomography(DEFAULT_COURT_QUAD);
    let inner = getDefaultInnerLines('full');

    // Drag leftKitchen line further left to u=0.25 and check kitchen classification
    const targetKitchenPt = applyHomography(H.courtToScreen, { x: 0.25, y: 0.5 });
    inner = updateInnerLineFromScreen('leftKitchen', targetKitchenPt, DEFAULT_COURT_QUAD, inner, 'full', H);
    assert.ok(Math.abs(inner.leftKitchenU - 0.25) < 0.01);

    // Bounce at u=0.30 (now inside expanded kitchen) -> inKitchen = true
    const inKitPt = applyHomography(H.courtToScreen, { x: 0.30, y: 0.5 });
    const kitRes = classifyBounce(inKitPt, DEFAULT_COURT_QUAD, 0, 0.25, 'full', H, inner);
    assert.equal(kitRes.isIn, true);
    assert.equal(kitRes.inKitchen, true);

    // Bounce at u=0.15 (behind kitchen in service court) -> inKitchen = false
    const backPt = applyHomography(H.courtToScreen, { x: 0.15, y: 0.5 });
    const backRes = classifyBounce(backPt, DEFAULT_COURT_QUAD, 0, 0.25, 'full', H, inner);
    assert.equal(backRes.isIn, true);
    assert.equal(backRes.inKitchen, false);

    // Verify 6 handles in full mode and 2 handles in left_half mode
    assert.equal(getInnerLineHandles(DEFAULT_COURT_QUAD, inner, 'full', H).length, 6);
    assert.equal(getInnerLineHandles(DEFAULT_COURT_QUAD, getDefaultInnerLines('left_half'), 'left_half', H).length, 2);
  });

  it('computes cross-court diagonal service box highlight polygons accurately', () => {
    const H = buildCourtHomography(DEFAULT_COURT_QUAD);
    const inner = getDefaultInnerLines('full');

    // Left serving from Even (Right = bottom-left) -> diagonal target is Top-Right!
    const evenPolys = getServiceHighlightPolygons(DEFAULT_COURT_QUAD, inner, 'full', 'left', 'even', H);
    assert.equal(evenPolys.serverBox.length, 4);
    assert.equal(evenPolys.targetBox.length, 4);

    // Server box centroid should be on bottom-left (y > midY, x < 0.5)
    const sAvgY = evenPolys.serverBox.reduce((a, p) => a + p.y, 0) / 4;
    const tAvgY = evenPolys.targetBox.reduce((a, p) => a + p.y, 0) / 4;
    assert.ok(sAvgY > tAvgY, 'Even left server box (bottom-left) must be below diagonal target box (top-right)');

    // Odd left server box (top-left) -> diagonal target is bottom-right!
    const oddPolys = getServiceHighlightPolygons(DEFAULT_COURT_QUAD, inner, 'full', 'left', 'odd', H);
    const osAvgY = oddPolys.serverBox.reduce((a, p) => a + p.y, 0) / 4;
    const otAvgY = oddPolys.targetBox.reduce((a, p) => a + p.y, 0) / 4;
    assert.ok(osAvgY < otAvgY, 'Odd left server box (top-left) must be above diagonal target box (bottom-right)');
  });

  it('converts optic yellow-green pickleball RGB to expected HSV range', () => {
    const hsv = rgbToHsv(208, 245, 48);
    assert.ok(hsv.h >= 65 && hsv.h <= 80);
    assert.ok(hsv.s >= 0.75);
    assert.ok(hsv.v >= 0.9);
    assert.equal(hueDistance(355, 5), 10);
  });
});
