/**
 * PickleVision Court Geometry, Projective Homography & Color Utilities
 * Pure ES module with zero DOM dependencies (runs in Browser & Node.js).
 *
 * Official USA Pickleball Court Dimensions:
 * - Full court: 44 ft (1341.12 cm) long x 20 ft (609.6 cm) wide
 * - Half court: 22 ft (670.56 cm) long x 20 ft (609.6 cm) wide
 * - Non-Volley Zone (Kitchen): 7 ft (213.36 cm) from net on each side
 * - Official ball radius: ~1.45 in (~3.7 cm) -> line contact tolerance
 */

export const VALID_COVERAGE_MODES = ['full', 'left_half', 'right_half'];

export const COURT_LENGTH_FULL_CM = 1341.12; // 44 ft
export const COURT_LENGTH_HALF_CM = 670.56;  // 22 ft
export const COURT_WIDTH_CM = 609.6;         // 20 ft
export const BALL_LINE_TOLERANCE_CM = 4.2;   // Ball radius (~3.7cm) + half line width margin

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

/* ==========================================================================
   3x3 Projective Homography (DLT Solver via Gaussian Elimination)
   Maps between Screen normalized coords (x, y) and Canonical Court coords (u, v) in [0,1]x[0,1]
   ========================================================================== */

function solveLinear8(A, b) {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    // Partial pivoting
    let maxRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxVal) {
        maxVal = v;
        maxRow = r;
      }
    }
    if (maxVal < 1e-12) return null;
    if (maxRow !== col) {
      const tmp = M[col];
      M[col] = M[maxRow];
      M[maxRow] = tmp;
    }

    const pivot = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= pivot;

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (Math.abs(factor) < 1e-15) continue;
      for (let j = col; j <= n; j++) {
        M[r][j] -= factor * M[col][j];
      }
    }
  }

  return M.map((row) => row[n]);
}

/**
 * Compute 3x3 homography H mapping 4 source points -> 4 destination points.
 * Returns flat 9-element Float64Array [h0..h7, 1], or null if degenerate.
 */
export function computeHomography(srcPts, dstPts) {
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const sx = srcPts[i].x;
    const sy = srcPts[i].y;
    const dx = dstPts[i].x;
    const dy = dstPts[i].y;

    A.push([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy]);
    b.push(dx);
    A.push([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy]);
    b.push(dy);
  }

  const h = solveLinear8(A, b);
  if (!h) return null;
  return new Float64Array([h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1]);
}

export function applyHomography(H, pt) {
  const w = H[6] * pt.x + H[7] * pt.y + H[8];
  if (Math.abs(w) < 1e-10) return null;
  return {
    x: (H[0] * pt.x + H[1] * pt.y + H[2]) / w,
    y: (H[3] * pt.x + H[4] * pt.y + H[5]) / w,
  };
}

const UNIT_SQUARE = [
  { x: 0, y: 0 }, // tl
  { x: 1, y: 0 }, // tr
  { x: 1, y: 1 }, // br
  { x: 0, y: 1 }, // bl
];

/**
 * Build both forward (screen -> court UV) and inverse (court UV -> screen) homographies for a quad.
 */
export function buildCourtHomography(quad) {
  const screenPts = [quad.tl, quad.tr, quad.br, quad.bl];
  const screenToCourt = computeHomography(screenPts, UNIT_SQUARE);
  const courtToScreen = computeHomography(UNIT_SQUARE, screenPts);
  return { screenToCourt, courtToScreen };
}

/**
 * Project a screen point into canonical court UV [0,1]x[0,1] and physical centimeters.
 */
export function screenToCourtMetric(point, quad, coverageMode = 'full', cachedH = null) {
  const H = cachedH?.screenToCourt || buildCourtHomography(quad).screenToCourt;
  if (!H) return null;
  const uv = applyHomography(H, point);
  if (!uv) return null;

  const lengthCm = coverageMode === 'full' ? COURT_LENGTH_FULL_CM : COURT_LENGTH_HALF_CM;
  const widthCm = COURT_WIDTH_CM;

  return {
    u: uv.x,
    v: uv.y,
    xCm: uv.x * lengthCm,
    yCm: uv.y * widthCm,
    lengthCm,
    widthCm,
  };
}

/**
 * Compute court net line endpoints using true projective homography (falls back to linear if degenerate).
 */
export function getNetMidline(quad, offset = 0, coverageMode = 'full', cachedH = null) {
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
  const invH = cachedH?.courtToScreen || buildCourtHomography(quad).courtToScreen;
  if (invH) {
    const top = applyHomography(invH, { x: t, y: 0 });
    const bottom = applyHomography(invH, { x: t, y: 1 });
    if (top && bottom) return { top, bottom };
  }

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
 * Compute Non-Volley Zone (Kitchen) lines via projective homography so perspective foreshortening is accurate.
 */
export function getKitchenLines(quad, netOffset = 0, coverageMode = 'full', cachedH = null) {
  const invH = cachedH?.courtToScreen || buildCourtHomography(quad).courtToScreen;
  const projectLine = (u) => {
    if (invH) {
      const top = applyHomography(invH, { x: u, y: 0 });
      const bottom = applyHomography(invH, { x: u, y: 1 });
      if (top && bottom) return { top, bottom };
    }
    return {
      top: {
        x: quad.tl.x + (quad.tr.x - quad.tl.x) * u,
        y: quad.tl.y + (quad.tr.y - quad.tl.y) * u,
      },
      bottom: {
        x: quad.bl.x + (quad.br.x - quad.bl.x) * u,
        y: quad.bl.y + (quad.br.y - quad.bl.y) * u,
      },
    };
  };

  if (coverageMode === 'left_half') {
    return { left: projectLine(1 - 7 / 22), right: null };
  }
  if (coverageMode === 'right_half') {
    return { left: null, right: projectLine(7 / 22) };
  }

  const tNet = Math.max(0.2, Math.min(0.8, 0.5 + netOffset));
  const halfKitchen = 0.5 * (7 / 22);
  return {
    left: projectLine(Math.max(0.05, tNet - halfKitchen)),
    right: projectLine(Math.min(0.95, tNet + halfKitchen)),
  };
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
 * Ray-casting point-in-polygon check (touching line = IN).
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

export function getPointCourtSide(point, quad, netOffset = 0, coverageMode = 'full', cachedH = null) {
  const net = getNetMidline(quad, netOffset, coverageMode, cachedH);
  const dx = net.bottom.x - net.top.x;
  const dy = net.bottom.y - net.top.y;
  const cross = dx * (point.y - net.top.y) - dy * (point.x - net.top.x);
  return cross >= 0 ? 'left' : 'right';
}

/**
 * Classify a bounce point using Projective Homography metric court coordinates.
 * Returns IN/OUT status, physical margin in centimeters (positive = inside, negative = outside),
 * and across-net filtering in split half-court modes.
 */
export function classifyBounce(
  point,
  quad,
  netOffset = 0,
  outMaxMargin = 0.25,
  coverageMode = 'full',
  cachedH = null
) {
  const side = getPointCourtSide(point, quad, netOffset, coverageMode, cachedH);

  if (coverageMode === 'left_half' && side === 'right') {
    return { isIn: false, isOut: false, ignored: true, acrossNet: true, side, distOut: 0, marginCm: 0 };
  }
  if (coverageMode === 'right_half' && side === 'left') {
    return { isIn: false, isOut: false, ignored: true, acrossNet: true, side, distOut: 0, marginCm: 0 };
  }

  const metric = screenToCourtMetric(point, quad, coverageMode, cachedH);
  const distOutScreen = distanceOutsideCourt(point, quad);

  let isIn;
  let marginCm = 0;

  if (metric) {
    // Distance inside each boundary in cm (negative means outside that edge)
    const dLeft = metric.xCm;
    const dRight = metric.lengthCm - metric.xCm;
    const dTop = metric.yCm;
    const dBottom = metric.widthCm - metric.yCm;

    // Signed distance to nearest perimeter line (positive = IN, negative = OUT)
    marginCm = Math.min(dLeft, dRight, dTop, dBottom);
    // Official rule: ball touching the line (within ball radius tolerance) is IN!
    isIn = marginCm >= -BALL_LINE_TOLERANCE_CM;
  } else {
    isIn = isPointInCourt(point, quad);
  }

  const isValidOut = !isIn && distOutScreen <= outMaxMargin;

  return {
    isIn,
    isOut: isValidOut,
    ignored: !isIn && !isValidOut,
    acrossNet: false,
    side: coverageMode === 'left_half' ? 'left' : coverageMode === 'right_half' ? 'right' : side,
    distOut: isIn ? 0 : distOutScreen,
    marginCm: Math.round(marginCm),
    courtUV: metric ? { u: metric.u, v: metric.v } : null,
  };
}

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

export function hueDistance(h1, h2) {
  const d = Math.abs(h1 - h2) % 360;
  return d > 180 ? 360 - d : d;
}
