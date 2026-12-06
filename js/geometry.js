/**
 * PickleVision Court Geometry, Projective Homography, Adjustable Inner Lines & Color Utilities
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

/**
 * Default inner court lines in canonical court UV space [0,1]x[0,1].
 * Storing inner lines in UV space ensures they track perspective automatically when outer corners move.
 */
export function getDefaultInnerLines(coverageMode = 'full') {
  if (coverageMode === 'left_half') {
    return {
      netTopU: 1.0,
      netBottomU: 1.0,
      leftKitchenU: 1 - 7 / 22,
      rightKitchenU: 1.0,
      leftServiceMidV: 0.5,
      rightServiceMidV: 0.5,
    };
  }
  if (coverageMode === 'right_half') {
    return {
      netTopU: 0.0,
      netBottomU: 0.0,
      leftKitchenU: 0.0,
      rightKitchenU: 7 / 22,
      leftServiceMidV: 0.5,
      rightServiceMidV: 0.5,
    };
  }
  return {
    netTopU: 0.5,
    netBottomU: 0.5,
    leftKitchenU: 0.5 - 7 / 44,
    rightKitchenU: 0.5 + 7 / 44,
    leftServiceMidV: 0.5,
    rightServiceMidV: 0.5,
  };
}

export function cloneInnerLines(lines, coverageMode = 'full') {
  const def = getDefaultInnerLines(coverageMode);
  if (!lines || typeof lines !== 'object') return def;
  return {
    netTopU: typeof lines.netTopU === 'number' ? lines.netTopU : def.netTopU,
    netBottomU: typeof lines.netBottomU === 'number' ? lines.netBottomU : def.netBottomU,
    leftKitchenU: typeof lines.leftKitchenU === 'number' ? lines.leftKitchenU : def.leftKitchenU,
    rightKitchenU: typeof lines.rightKitchenU === 'number' ? lines.rightKitchenU : def.rightKitchenU,
    leftServiceMidV: typeof lines.leftServiceMidV === 'number' ? lines.leftServiceMidV : def.leftServiceMidV,
    rightServiceMidV: typeof lines.rightServiceMidV === 'number' ? lines.rightServiceMidV : def.rightServiceMidV,
  };
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

/* ==========================================================================
   3x3 Projective Homography (DLT Solver via Gaussian Elimination)
   ========================================================================== */

function solveLinear8(A, b) {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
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

export function buildCourtHomography(quad) {
  const screenPts = [quad.tl, quad.tr, quad.br, quad.bl];
  const screenToCourt = computeHomography(screenPts, UNIT_SQUARE);
  const courtToScreen = computeHomography(UNIT_SQUARE, screenPts);
  return { screenToCourt, courtToScreen };
}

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

function projectUVPoint(quad, u, v, invH) {
  if (invH) {
    const p = applyHomography(invH, { x: u, y: v });
    if (p) return p;
  }
  // Bilinear fallback if homography is degenerate
  const topX = quad.tl.x + (quad.tr.x - quad.tl.x) * u;
  const topY = quad.tl.y + (quad.tr.y - quad.tl.y) * u;
  const botX = quad.bl.x + (quad.br.x - quad.bl.x) * u;
  const botY = quad.bl.y + (quad.br.y - quad.bl.y) * u;
  return {
    x: topX + (botX - topX) * v,
    y: topY + (botY - topY) * v,
  };
}

/**
 * Compute court net line endpoints using innerLines (supports angled net calibration) or legacy netOffset.
 */
export function getNetMidline(quad, offset = 0, coverageMode = 'full', cachedH = null, innerLines = null) {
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

  const uTop = clamp((innerLines ? innerLines.netTopU : 0.5) + offset, 0.2, 0.8);
  const uBot = clamp((innerLines ? innerLines.netBottomU : 0.5) + offset, 0.2, 0.8);
  const invH = cachedH?.courtToScreen || buildCourtHomography(quad).courtToScreen;

  return {
    top: projectUVPoint(quad, uTop, 0, invH),
    bottom: projectUVPoint(quad, uBot, 1, invH),
  };
}

/**
 * Compute Non-Volley Zone (Kitchen) lines via projective homography & adjustable innerLines.
 */
export function getKitchenLines(quad, netOffset = 0, coverageMode = 'full', cachedH = null, innerLines = null) {
  const invH = cachedH?.courtToScreen || buildCourtHomography(quad).courtToScreen;
  const projectLine = (u) => ({
    top: projectUVPoint(quad, u, 0, invH),
    bottom: projectUVPoint(quad, u, 1, invH),
  });

  if (coverageMode === 'left_half') {
    const u = clamp(innerLines ? innerLines.leftKitchenU : 1 - 7 / 22, 0.1, 0.94);
    return { left: projectLine(u), right: null };
  }
  if (coverageMode === 'right_half') {
    const u = clamp(innerLines ? innerLines.rightKitchenU : 7 / 22, 0.06, 0.9);
    return { left: null, right: projectLine(u) };
  }

  const uLeft = clamp(
    (innerLines ? innerLines.leftKitchenU : 0.5 - 7 / 44) + netOffset,
    0.05,
    0.78
  );
  const uRight = clamp(
    (innerLines ? innerLines.rightKitchenU : 0.5 + 7 / 44) + netOffset,
    0.22,
    0.95
  );

  return {
    left: projectLine(uLeft),
    right: projectLine(uRight),
  };
}

/**
 * Compute Left & Right Service Centerlines (dividing each service court into Even/Odd boxes).
 */
export function getServiceCenterlines(quad, netOffset = 0, coverageMode = 'full', cachedH = null, innerLines = null) {
  const invH = cachedH?.courtToScreen || buildCourtHomography(quad).courtToScreen;
  const lines = cloneInnerLines(innerLines, coverageMode);

  let left = null;
  let right = null;

  if (coverageMode === 'full' || coverageMode === 'left_half') {
    const uEnd = clamp(lines.leftKitchenU + (coverageMode === 'full' ? netOffset : 0), 0.08, 0.94);
    const v = clamp(lines.leftServiceMidV, 0.15, 0.85);
    left = {
      start: projectUVPoint(quad, 0, v, invH),
      end: projectUVPoint(quad, uEnd, v, invH),
    };
  }

  if (coverageMode === 'full' || coverageMode === 'right_half') {
    const uStart = clamp(lines.rightKitchenU + (coverageMode === 'full' ? netOffset : 0), 0.06, 0.92);
    const v = clamp(lines.rightServiceMidV, 0.15, 0.85);
    right = {
      start: projectUVPoint(quad, uStart, v, invH),
      end: projectUVPoint(quad, 1, v, invH),
    };
  }

  return { left, right };
}

/**
 * Return screen-space draggable handle definitions for Inner Line Calibration mode.
 */
export function getInnerLineHandles(quad, innerLines, coverageMode = 'full', cachedH = null, netOffset = 0) {
  const invH = cachedH?.courtToScreen || buildCourtHomography(quad).courtToScreen;
  const lines = cloneInnerLines(innerLines, coverageMode);
  const off = coverageMode === 'full' ? netOffset : 0;
  const handles = [];

  if (coverageMode === 'full') {
    handles.push(
      {
        key: 'netTop',
        label: '網頂',
        color: '#ffffff',
        pt: projectUVPoint(quad, clamp(lines.netTopU + off, 0.2, 0.8), 0.04, invH),
      },
      {
        key: 'netBottom',
        label: '網底',
        color: '#ffffff',
        pt: projectUVPoint(quad, clamp(lines.netBottomU + off, 0.2, 0.8), 0.96, invH),
      }
    );
  }

  if (coverageMode === 'full' || coverageMode === 'left_half') {
    const lkU = clamp(lines.leftKitchenU + off, 0.08, 0.92);
    handles.push(
      {
        key: 'leftKitchen',
        label: '左廚',
        color: '#38bdf8',
        pt: projectUVPoint(quad, lkU, 0.5, invH),
      },
      {
        key: 'leftServiceMid',
        label: '左中',
        color: '#93c5fd',
        pt: projectUVPoint(quad, lkU * 0.5, clamp(lines.leftServiceMidV, 0.15, 0.85), invH),
      }
    );
  }

  if (coverageMode === 'full' || coverageMode === 'right_half') {
    const rkU = clamp(lines.rightKitchenU + off, 0.08, 0.92);
    handles.push(
      {
        key: 'rightKitchen',
        label: '右廚',
        color: '#fb923c',
        pt: projectUVPoint(quad, rkU, 0.5, invH),
      },
      {
        key: 'rightServiceMid',
        label: '右中',
        color: '#fdba74',
        pt: projectUVPoint(quad, (rkU + 1) * 0.5, clamp(lines.rightServiceMidV, 0.15, 0.85), invH),
      }
    );
  }

  return handles;
}

/**
 * Update innerLines safely from a dragged screen coordinate (nx, ny) projected into canonical UV.
 */
export function updateInnerLineFromScreen(handleKey, screenPt, quad, innerLines, coverageMode = 'full', cachedH = null) {
  const H = cachedH?.screenToCourt || buildCourtHomography(quad).screenToCourt;
  if (!H) return cloneInnerLines(innerLines, coverageMode);
  const uv = applyHomography(H, screenPt);
  if (!uv) return cloneInnerLines(innerLines, coverageMode);

  const next = cloneInnerLines(innerLines, coverageMode);
  const minGap = 0.05;

  if (handleKey === 'netTop' && coverageMode === 'full') {
    next.netTopU = clamp(uv.x, 0.22, 0.78);
    if (next.leftKitchenU > next.netTopU - minGap) next.leftKitchenU = Math.max(0.08, next.netTopU - minGap);
    if (next.rightKitchenU < next.netTopU + minGap) next.rightKitchenU = Math.min(0.92, next.netTopU + minGap);
  } else if (handleKey === 'netBottom' && coverageMode === 'full') {
    next.netBottomU = clamp(uv.x, 0.22, 0.78);
    if (next.leftKitchenU > next.netBottomU - minGap) next.leftKitchenU = Math.max(0.08, next.netBottomU - minGap);
    if (next.rightKitchenU < next.netBottomU + minGap) next.rightKitchenU = Math.min(0.92, next.netBottomU + minGap);
  } else if (handleKey === 'leftKitchen') {
    const maxU = coverageMode === 'left_half' ? 0.92 : Math.min(next.netTopU, next.netBottomU) - minGap;
    next.leftKitchenU = clamp(uv.x, 0.08, Math.max(0.1, maxU));
  } else if (handleKey === 'rightKitchen') {
    const minU = coverageMode === 'right_half' ? 0.08 : Math.max(next.netTopU, next.netBottomU) + minGap;
    next.rightKitchenU = clamp(uv.x, Math.min(0.9, minU), 0.92);
  } else if (handleKey === 'leftServiceMid') {
    next.leftServiceMidV = clamp(uv.y, 0.15, 0.85);
  } else if (handleKey === 'rightServiceMid') {
    next.rightServiceMidV = clamp(uv.y, 0.15, 0.85);
  }

  return next;
}

/**
 * Compute perspective-projected polygons for the active Serving Box & Diagonal Target Receiving Box.
 * Sideline view convention:
 * - Left player faces Right (+u): Right/Even box = Bottom (v in [midV, 1]), Left/Odd box = Top (v in [0, midV])
 * - Right player faces Left (-u): Right/Even box = Top (v in [0, midV]), Left/Odd box = Bottom (v in [midV, 1])
 */
export function getServiceHighlightPolygons(
  quad,
  innerLines,
  coverageMode = 'full',
  servingCourtSide = 'left',
  parity = 'even',
  cachedH = null,
  netOffset = 0
) {
  const invH = cachedH?.courtToScreen || buildCourtHomography(quad).courtToScreen;
  const lines = cloneInnerLines(innerLines, coverageMode);
  const off = coverageMode === 'full' ? netOffset : 0;
  const isEven = parity !== 'odd';

  const makeQuad = (u0, u1, v0, v1) => [
    projectUVPoint(quad, u0, v0, invH),
    projectUVPoint(quad, u1, v0, invH),
    projectUVPoint(quad, u1, v1, invH),
    projectUVPoint(quad, u0, v1, invH),
  ];

  const lkU = clamp(lines.leftKitchenU + off, 0.08, 0.92);
  const rkU = clamp(lines.rightKitchenU + off, 0.08, 0.92);
  const lmV = clamp(lines.leftServiceMidV, 0.15, 0.85);
  const rmV = clamp(lines.rightServiceMidV, 0.15, 0.85);

  const leftBox = isEven ? makeQuad(0, lkU, lmV, 1) : makeQuad(0, lkU, 0, lmV);
  const rightBox = isEven ? makeQuad(rkU, 1, 0, rmV) : makeQuad(rkU, 1, rmV, 1);

  let serverBox = null;
  let targetBox = null;

  if (servingCourtSide === 'left') {
    if (coverageMode === 'full' || coverageMode === 'left_half') serverBox = leftBox;
    if (coverageMode === 'full' || coverageMode === 'right_half') targetBox = rightBox;
  } else {
    if (coverageMode === 'full' || coverageMode === 'right_half') serverBox = rightBox;
    if (coverageMode === 'full' || coverageMode === 'left_half') targetBox = leftBox;
  }

  return { serverBox, targetBox };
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

export function getPointCourtSide(
  point,
  quad,
  netOffset = 0,
  coverageMode = 'full',
  cachedH = null,
  innerLines = null
) {
  const net = getNetMidline(quad, netOffset, coverageMode, cachedH, innerLines);
  const dx = net.bottom.x - net.top.x;
  const dy = net.bottom.y - net.top.y;
  const cross = dx * (point.y - net.top.y) - dy * (point.x - net.top.x);
  return cross >= 0 ? 'left' : 'right';
}

/**
 * Classify a bounce point using Projective Homography metric coordinates & calibrated inner lines.
 */
export function classifyBounce(
  point,
  quad,
  netOffset = 0,
  outMaxMargin = 0.25,
  coverageMode = 'full',
  cachedH = null,
  innerLines = null
) {
  const side = getPointCourtSide(point, quad, netOffset, coverageMode, cachedH, innerLines);

  if (coverageMode === 'left_half' && side === 'right') {
    return { isIn: false, isOut: false, ignored: true, acrossNet: true, inKitchen: false, side, distOut: 0, marginCm: 0 };
  }
  if (coverageMode === 'right_half' && side === 'left') {
    return { isIn: false, isOut: false, ignored: true, acrossNet: true, inKitchen: false, side, distOut: 0, marginCm: 0 };
  }

  const metric = screenToCourtMetric(point, quad, coverageMode, cachedH);
  const distOutScreen = distanceOutsideCourt(point, quad);
  const lines = cloneInnerLines(innerLines, coverageMode);
  const off = coverageMode === 'full' ? netOffset : 0;

  let isIn;
  let marginCm = 0;
  let inKitchen = false;

  if (metric) {
    const dLeft = metric.xCm;
    const dRight = metric.lengthCm - metric.xCm;
    const dTop = metric.yCm;
    const dBottom = metric.widthCm - metric.yCm;

    marginCm = Math.min(dLeft, dRight, dTop, dBottom);
    isIn = marginCm >= -BALL_LINE_TOLERANCE_CM;

    if (isIn) {
      if (coverageMode === 'full') {
        inKitchen = metric.u >= lines.leftKitchenU + off && metric.u <= lines.rightKitchenU + off;
      } else if (coverageMode === 'left_half') {
        inKitchen = metric.u >= lines.leftKitchenU;
      } else if (coverageMode === 'right_half') {
        inKitchen = metric.u <= lines.rightKitchenU;
      }
    }
  } else {
    isIn = isPointInCourt(point, quad);
  }

  const isValidOut = !isIn && distOutScreen <= outMaxMargin;

  return {
    isIn,
    isOut: isValidOut,
    ignored: !isIn && !isValidOut,
    acrossNet: false,
    inKitchen,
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
