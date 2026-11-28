/**
 * PickleVision Ball Trajectory Physics, Circularity Scoring & Sub-Frame Bounce Solver
 * Pure ES module with zero DOM dependencies (runs in Browser & Node.js).
 *
 * Solves three real-world vision pain points:
 * 1. Blob Circularity & Shape Scoring: rejects elongated yellow clothing / bright line glare.
 * 2. Constant-Acceleration Physics Predictor: predicts next ROI window for high-res 2nd-stage crop.
 * 3. Sub-Frame Parabolic Bounce Intersection + Ground-Bounce vs Paddle-Hit Discriminator:
 *    - Computes exact sub-frame impact point (x*, y*) between frames using pre/post trajectory lines.
 *    - Rejects paddle returns/volleys (where vx flips sign or kinetic speed spikes sharply).
 *    - Produces a calibrated confidence score (0..1) for every detected bounce.
 */

/**
 * Score a candidate pixel blob by compactness (fill ratio), aspect ratio, and size plausibility.
 * Returns { valid, score, circularity, aspectRatio }.
 */
export function evaluateBallBlob({ mass, width, height, minMass = 6, maxMass = 650, expectedSpeed = 0 }) {
  if (mass < minMass || mass > maxMass || width <= 0 || height <= 0) {
    return { valid: false, score: 0, circularity: 0, aspectRatio: 0 };
  }

  const aspectRatio = Math.min(width, height) / Math.max(width, height);
  // Fast-moving balls stretch slightly due to shutter motion blur; allow slightly lower aspect when moving fast
  const minAspect = expectedSpeed > 0.7 ? 0.30 : 0.42;
  if (aspectRatio < minAspect) {
    return { valid: false, score: 0, circularity: 0, aspectRatio };
  }

  const bboxArea = Math.max(1, width * height);
  // Ideal filled circle inside bounding box has fill ratio pi/4 ≈ 0.785
  const fillRatio = Math.min(1, mass / bboxArea);
  if (fillRatio < 0.24) {
    return { valid: false, score: 0, circularity: fillRatio, aspectRatio };
  }

  // Circularity peaks when aspectRatio -> 1 and fillRatio -> 0.785
  const fillScore = 1 - Math.min(1, Math.abs(fillRatio - 0.76) / 0.65);
  const circularity = aspectRatio * 0.58 + fillScore * 0.42;

  return {
    valid: true,
    score: mass * (0.45 + circularity * 0.9),
    circularity,
    aspectRatio,
  };
}

/**
 * Predict next normalized ball position using recent velocity + subtle downward gravity bias.
 * Used to position the Stage-2 High-Resolution ROI crop window.
 */
export function predictNextBallPosition(trail, dtSec, gravityY = 0.85) {
  if (!trail || trail.length === 0) return null;
  const last = trail[trail.length - 1];
  const dt = Math.max(0.008, Math.min(0.08, dtSec));

  if (trail.length < 2) {
    return { x: last.x, y: last.y, speed: 0 };
  }

  const prev = trail[trail.length - 2];
  const span = Math.max(0.01, last.t - prev.t);
  const vx = (last.x - prev.x) / span;
  const vy = (last.y - prev.y) / span;

  const px = Math.max(0.02, Math.min(0.98, last.x + vx * dt));
  const py = Math.max(0.02, Math.min(0.98, last.y + vy * dt + 0.5 * gravityY * dt * dt));
  return {
    x: px,
    y: py,
    vx,
    vy,
    speed: Math.hypot(vx, vy),
  };
}

/**
 * Fit simple linear velocity (vx, vy) over a short array of trajectory points [{x, y, t}].
 */
function fitLinearSegment(pts) {
  if (pts.length < 2) return null;
  const n = pts.length;
  const t0 = pts[0].t;
  let sumT = 0;
  let sumTT = 0;
  let sumX = 0;
  let sumY = 0;
  let sumTX = 0;
  let sumTY = 0;

  for (const p of pts) {
    const dt = p.t - t0;
    sumT += dt;
    sumTT += dt * dt;
    sumX += p.x;
    sumY += p.y;
    sumTX += dt * p.x;
    sumTY += dt * p.y;
  }

  const denom = n * sumTT - sumT * sumT;
  if (Math.abs(denom) < 1e-9) return null;

  const vx = (n * sumTX - sumT * sumX) / denom;
  const vy = (n * sumTY - sumT * sumY) / denom;
  const x0 = (sumX - vx * sumT) / n;
  const y0 = (sumY - vy * sumT) / n;

  return { t0, x0, y0, vx, vy };
}

/**
 * Solve sub-frame bounce impact point (x*, y*, t*) by intersecting the incoming falling line
 * and outgoing rising line, and classify whether the reversal is a genuine ground bounce
 * or a paddle return/volley!
 *
 * @param {Array<{x:number, y:number, t:number, circularity?:number}>} fallingPts (2-4 points before min/max y)
 * @param {Array<{x:number, y:number, t:number, circularity?:number}>} risingPts  (2-3 points after impact)
 */
export function analyzeBouncePhysics(fallingPts, risingPts) {
  if (!fallingPts || fallingPts.length < 2 || !risingPts || risingPts.length < 2) {
    return { isGroundBounce: false, reason: 'insufficient_points', confidence: 0 };
  }

  // If the last falling point is already bottoming out at the bounce vertex, exclude it from the pre-impact slope fit
  let cleanFalling = fallingPts;
  if (fallingPts.length >= 3) {
    const a = fallingPts[fallingPts.length - 3];
    const b = fallingPts[fallingPts.length - 2];
    const c = fallingPts[fallingPts.length - 1];
    const vyPrev = (b.y - a.y) / Math.max(0.005, b.t - a.t);
    const vyLast = (c.y - b.y) / Math.max(0.005, c.t - b.t);
    if (vyPrev > 0.18 && vyLast < vyPrev * 0.65) {
      cleanFalling = fallingPts.slice(0, -1);
    }
  }

  const pre = fitLinearSegment(cleanFalling);
  const post = fitLinearSegment(risingPts);
  if (!pre || !post) {
    return { isGroundBounce: false, reason: 'degenerate_fit', confidence: 0 };
  }

  // Must be falling downward (+y in screen coords) before, and rising (-y) or sharply arrested after
  if (pre.vy <= 0.12) {
    return { isGroundBounce: false, reason: 'not_falling', confidence: 0 };
  }
  if (post.vy >= 0.06) {
    return { isGroundBounce: false, reason: 'not_rebounding', confidence: 0 };
  }

  // 1. Paddle-Hit Discriminator: Strong horizontal velocity reversal check
  // On a real ground bounce, the ball continues in the same horizontal direction (vx sign preserved).
  // A paddle return across the net strongly reverses vx!
  const strongHorizontal = Math.abs(pre.vx) > 0.22 && Math.abs(post.vx) > 0.22;
  if (strongHorizontal && pre.vx * post.vx < 0) {
    return {
      isGroundBounce: false,
      isPaddleHit: true,
      reason: 'horizontal_reversal_paddle_hit',
      confidence: 0.15,
    };
  }

  // 2. Energy / Speed-Spike Discriminator:
  // A ground bounce loses kinetic energy; a paddle smash/drive sharply increases speed!
  const speedPre = Math.hypot(pre.vx, pre.vy);
  const speedPost = Math.hypot(post.vx, post.vy);
  const speedRatio = speedPost / Math.max(0.05, speedPre);
  if (speedRatio > 1.70) {
    return {
      isGroundBounce: false,
      isPaddleHit: true,
      reason: 'speed_spike_paddle_hit',
      confidence: 0.2,
    };
  }

  // 3. Restitution check (vertical bounce ratio)
  const restitution = Math.abs(post.vy) / Math.max(0.05, pre.vy);
  if (restitution > 1.45) {
    return {
      isGroundBounce: false,
      isPaddleHit: true,
      reason: 'excessive_upward_impulse',
      confidence: 0.22,
    };
  }

  // 4. Solve sub-frame intersection time t* where y_pre(t*) == y_post(t*)
  // pre.y0 + pre.vy*(t - pre.t0) = post.y0 + post.vy*(t - post.t0)
  const dVy = pre.vy - post.vy;
  const lastFall = fallingPts[fallingPts.length - 1];
  const firstRise = risingPts[0];

  let impactT = lastFall.t;
  let impactX = lastFall.x;
  let impactY = Math.max(lastFall.y, firstRise.y);

  if (Math.abs(dVy) > 0.05) {
    const rhs = post.y0 - post.vy * post.t0 - (pre.y0 - pre.vy * pre.t0);
    const tStar = rhs / dVy;

    // Clamp t* to a physically plausible window around the observed reversal
    const minT = lastFall.t - 0.05;
    const maxT = firstRise.t + 0.05;
    if (tStar >= minT && tStar <= maxT) {
      impactT = tStar;
      const xPre = pre.x0 + pre.vx * (tStar - pre.t0);
      const xPost = post.x0 + post.vx * (tStar - post.t0);
      impactX = (xPre + xPost) * 0.5;
      impactY = pre.y0 + pre.vy * (tStar - pre.t0);
    }
  }

  // Compute calibrated confidence score (0.45 .. 0.98)
  let conf = 0.62;
  // Ideal pickleball bounce restitution is around 0.40 - 0.85
  if (restitution >= 0.25 && restitution <= 0.92) conf += 0.14;
  // Energy dissipation (speedPost <= speedPre * 1.08)
  if (speedRatio <= 1.12) conf += 0.10;
  // Consistent horizontal direction
  if (!strongHorizontal || pre.vx * post.vx > 0) conf += 0.06;
  // Average circularity of tracked ball blobs
  const allPts = [...fallingPts, ...risingPts];
  const avgCirc =
    allPts.reduce((acc, p) => acc + (p.circularity ?? 0.72), 0) / Math.max(1, allPts.length);
  conf += Math.max(-0.1, Math.min(0.08, (avgCirc - 0.55) * 0.22));

  const confidence = Math.max(0.35, Math.min(0.98, Number(conf.toFixed(2))));

  return {
    isGroundBounce: true,
    isPaddleHit: false,
    impact: {
      x: Math.max(0, Math.min(1, impactX)),
      y: Math.max(0, Math.min(1, impactY)),
      t: impactT,
    },
    preVelocity: { vx: pre.vx, vy: pre.vy },
    postVelocity: { vx: post.vx, vy: post.vy },
    restitution: Number(restitution.toFixed(2)),
    confidence,
  };
}
