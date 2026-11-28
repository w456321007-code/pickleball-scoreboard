/**
 * PickleVision Court Geometry & Color Utilities
 * Pure ES module with zero DOM dependencies (runs in Browser & Node.js).
 *
 * Supports three court coverage modes:
 * - 'full':       4-corner quad spans full court, net midline divides left/right halves.
 * - 'left_half':  4-corner quad spans ONLY left half-court (TR->BR edge is the net).
 *                 Bounces past the net into the right half-court are ignored by this camera.
 * - 'right_half': 4-corner quad spans ONLY right half-court (TL->BL edge is the net).
 *                 Bounces past the net into the left half-court are ignored by this camera.
 */

export const VALID_COVERAGE_MODES = ['full', 'left_half', 'right_half'];

export const DEFAULT_COURT_QUAD = {
  tl: { x: 0.14, y: 0.30 },
  tr: { x: 0.86, y: 0.30 },
  br: { x: 0.94, y: 0.88 },
  bl: { x: 0.06, y: 0.88 },
};

export const DEFAULT_LEFT_HALF_QUAD = {
  tl: { x: 0.12, y: 0.28 },
  tr: { x: 0.88, y: 0.28 },
  br: { x: 0.92, y: 0.88 },
  bl: { x: 0.08, y: 0.88 },
};

export const DEFAULT_RIGHT_HALF_QUAD = {
  tl: { x: 0.12, y: 0.28 },
  tr: { x: 0.88, y: 0.28 },
  br: { x: 0.92, y: 0.88 },
  bl: { x: 0.08, y: 0.88 },
};

export function cloneQuad(quad) {
  return {
    tl: { x: quad.tl.x, y: quad.tl.y },
    tr: { x: quad.tr.x, y: quad.tr.y },
    br: { x: quad.br.x, y: quad.br.y },
    bl: { x: quad.bl.x, y: quad.bl.y },
  };
}

export function getDefaultQuadForCoverage(coverageMode = 'full') {
  if (coverageMode === 'left_half') return cloneQuad(DEFAULT_LEFT_HALF_QUAD);
  if (coverageMode === 'right_half') return cloneQuad(DEFAULT_RIGHT_HALF_QUAD);
  return cloneQuad(DEFAULT_COURT_QUAD);
}

/**
 * Compute court net line endpoints according to coverageMode.
 * - full:       center midline (top-mid -> bottom-mid) with optional offset (-0.15..0.15)
 * - left_half:  right edge of quad (TR -> BR)
 * - right_half: left edge of quad (TL -> BL)
 */
export function getNetMidline(quad, offset = 0, coverageMode = 'full') {
  if (coverageMode === 'left_half') {
    return {
      top: { x: quad.tr.x, y: quad.tr.y },
      bottom: { x: quad.br.x, y: quad.br.y },
    };
  }
  if (coverageMode === 'right_half') {
    return {
      top: { x: quad.tl.x, y: quad.tl.y },
      bottom: { x: quad.bl.x, y: quad.bl.y },
    };
  }
  const t = Math.max(0.2, Math.min(0.8, 0.5 + offset));
  return {
    top: {
      x: quad.tl.x + (quad.tr.x - quad.tl.x) * t,
      y: quad.tl.y + (quad.tr.y - quad.tl.y) * t,
    },
    bottom: {
      x: quad.bl.x + (quad.br.x - quad.bl.x) * t,
      y: quad.bl.y + (quad.br.y - quad.bl.y) * t,
    },
  };
}

/**
 * Compute Non-Volley Zone (Kitchen) lines (official 7ft / 22ft ≈ 0.318 of each half-court).
 */
export function getKitchenLines(quad, netOffset = 0, coverageMode = 'full') {
  const lerpLine = (t) => ({
    top: {
      x: quad.tl.x + (quad.tr.x - quad.tl.x) * t,
      y: quad.tl.y + (quad.tr.y - quad.tl.y) * t,
    },
    bottom: {
      x: quad.bl.x + (quad.br.x - quad.bl.x) * t,
      y: quad.bl.y + (quad.br.y - quad.bl.y) * t,
    },
  });

  if (coverageMode === 'left_half') {
    // Net is at u=1.0, kitchen line is at u = 1 - 7/22 ≈ 0.682
    return { left: lerpLine(1 - 7 / 22), right: null };
  }
  if (coverageMode === 'right_half') {
    // Net is at u=0.0, kitchen line is at u = 7/22 ≈ 0.318
    return { left: null, right: lerpLine(7 / 22) };
  }

  const tNet = Math.max(0.2, Math.min(0.8, 0.5 + netOffset));
  const halfKitchen = 0.5 * (7 / 22); // ≈ 0.159
  const tLeft = Math.max(0.05, tNet - halfKitchen);
  const tRight = Math.min(0.95, tNet + halfKitchen);

  return {
    left: lerpLine(tLeft),
    right: lerpLine(tRight),
  };
}

/**
 * Ray-casting point-in-polygon check for the 4-corner court quad.
 * Points on the boundary are treated as IN (official pickleball: ball touching the line is IN).
 */
export function isPointInCourt(point, quad, lineTolerance = 0.004) {
  const poly = [quad.tl, quad.tr, quad.br, quad.bl];

  for (let i = 0; i < 4; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % 4];
    if (pointToSegmentDistance(point, a, b) <= lineTolerance) {
      return true;
    }
  }

  let inside = false;
  for (let i = 0, j = 3; i < 4; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;

    const intersect =
      yi > point.y !== yj > point.y &&
      point.x < ((xj - xi) * (point.y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function pointToSegmentDistance(p, a, b) {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const lenSq = abx * abx + aby * aby;
  if (lenSq < 1e-12) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq));
  const px = a.x + t * abx;
  const py = a.y + t * aby;
  return Math.hypot(p.x - px, p.y - py);
}

/**
 * Minimum distance from point to the court polygon edges (0 if inside).
 */
export function distanceOutsideCourt(point, quad) {
  if (isPointInCourt(point, quad)) return 0;
  const poly = [quad.tl, quad.tr, quad.br, quad.bl];
  let minDist = Infinity;
  for (let i = 0; i < 4; i++) {
    const d = pointToSegmentDistance(point, poly[i], poly[(i + 1) % 4]);
    if (d < minDist) minDist = d;
  }
  return minDist;
}

/**
 * Determine whether a point lies on the 'left' or 'right' side of the net line.
 * In screen coords (x right, y down):
 *   vector top->bottom points downward (+y).
 *   If point is to the LEFT of the line, cross product is POSITIVE (>= 0).
 *   If point is to the RIGHT of the line, cross product is NEGATIVE (< 0).
 */
export function getPointCourtSide(point, quad, netOffset = 0, coverageMode = 'full') {
  const net = getNetMidline(quad, netOffset, coverageMode);
  const dx = net.bottom.x - net.top.x;
  const dy = net.bottom.y - net.top.y;
  const cross = dx * (point.y - net.top.y) - dy * (point.x - net.top.x);
  return cross >= 0 ? 'left' : 'right';
}

/**
 * Classify a bounce point relative to the calibrated court and coverage mode.
 * In half-court modes, bounces landing across the net on the opposite half-court are ignored
 * so the dedicated opposite-half camera handles them without false OUT calls.
 */
export function classifyBounce(
  point,
  quad,
  netOffset = 0,
  outMaxMargin = 0.25,
  coverageMode = 'full'
) {
  const side = getPointCourtSide(point, quad, netOffset, coverageMode);

  // In split half-court modes, ignore bounces that belong to the opposite half-court across the net
  if (coverageMode === 'left_half' && side === 'right') {
    return { isIn: false, isOut: false, ignored: true, acrossNet: true, side, distOut: 0 };
  }
  if (coverageMode === 'right_half' && side === 'left') {
    return { isIn: false, isOut: false, ignored: true, acrossNet: true, side, distOut: 0 };
  }

  const isIn = isPointInCourt(point, quad);
  const distOut = isIn ? 0 : distanceOutsideCourt(point, quad);
  const isValidOut = !isIn && distOut <= outMaxMargin;

  return {
    isIn,
    isOut: isValidOut,
    ignored: !isIn && !isValidOut,
    acrossNet: false,
    side: coverageMode === 'left_half' ? 'left' : coverageMode === 'right_half' ? 'right' : side,
    distOut,
  };
}

/**
 * Convert RGB (0..255) to HSV (h: 0..360, s: 0..1, v: 0..1).
 */
export function rgbToHsv(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;

  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;

  let h = 0;
  if (d > 1e-6) {
    if (max === rn) {
      h = 60 * (((gn - bn) / d) % 6);
    } else if (max === gn) {
      h = 60 * ((bn - rn) / d + 2);
    } else {
      h = 60 * ((rn - gn) / d + 4);
    }
    if (h < 0) h += 360;
  }

  const s = max === 0 ? 0 : d / max;
  const v = max;
  return { h, s, v };
}

/**
 * Shortest angular distance on the 360° hue circle.
 */
export function hueDistance(h1, h2) {
  const d = Math.abs(h1 - h2) % 360;
  return d > 180 ? 360 - d : d;
}
