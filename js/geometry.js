/**
 * PickleVision Court Geometry & Color Utilities
 * Pure ES module with zero DOM dependencies (runs in Browser & Node.js).
 */

export const DEFAULT_COURT_QUAD = {
  tl: { x: 0.14, y: 0.30 },
  tr: { x: 0.86, y: 0.30 },
  br: { x: 0.94, y: 0.88 },
  bl: { x: 0.06, y: 0.88 },
};

export function cloneQuad(quad) {
  return {
    tl: { x: quad.tl.x, y: quad.tl.y },
    tr: { x: quad.tr.x, y: quad.tr.y },
    br: { x: quad.br.x, y: quad.br.y },
    bl: { x: quad.bl.x, y: quad.bl.y },
  };
}

/**
 * Compute court center net line endpoints (top-mid -> bottom-mid) with optional offset (-0.15..0.15).
 */
export function getNetMidline(quad, offset = 0) {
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
 * Compute Non-Volley Zone (Kitchen) lines at relative u along the court length (official 7ft / 22ft ≈ 0.318 from net).
 */
export function getKitchenLines(quad, netOffset = 0) {
  const tNet = Math.max(0.2, Math.min(0.8, 0.5 + netOffset));
  const halfKitchen = 0.5 * (7 / 22); // ≈ 0.159
  const tLeft = Math.max(0.05, tNet - halfKitchen);
  const tRight = Math.min(0.95, tNet + halfKitchen);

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

  // First check if point is within lineTolerance of any boundary edge -> IN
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
 * Determine whether a point lies on the 'left' or 'right' side of the net midline.
 * Uses signed cross product of (bottom - top) x (point - top).
 * In screen coords (x right, y down):
 *   vector top->bottom points downward (+y).
 *   If point is to the LEFT of the line, cross product is POSITIVE (> 0).
 *   If point is to the RIGHT of the line, cross product is NEGATIVE (< 0).
 */
export function getPointCourtSide(point, quad, netOffset = 0) {
  const net = getNetMidline(quad, netOffset);
  const dx = net.bottom.x - net.top.x;
  const dy = net.bottom.y - net.top.y;
  const cross = dx * (point.y - net.top.y) - dy * (point.x - net.top.x);
  return cross >= 0 ? 'left' : 'right';
}

/**
 * Classify a bounce point relative to the calibrated court.
 */
export function classifyBounce(point, quad, netOffset = 0, outMaxMargin = 0.25) {
  const isIn = isPointInCourt(point, quad);
  const side = getPointCourtSide(point, quad, netOffset);
  const distOut = isIn ? 0 : distanceOutsideCourt(point, quad);
  const isValidOut = !isIn && distOut <= outMaxMargin;

  return {
    isIn,
    isOut: isValidOut,
    ignored: !isIn && !isValidOut,
    side,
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
