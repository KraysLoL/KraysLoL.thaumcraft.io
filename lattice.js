// Reconstruction of a flat-top hexagonal grid from model detections.
// Input detections use image-pixel coordinates of box centres:
//   { x, y, w, h, cls, score }
// All geometry in this module is independent from DOM and canvas.

export const DIRECTIONS = Object.freeze([
  [1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1],
]);

const SQRT3 = Math.sqrt(3);
const ROUNDING_TOLERANCE = 0.35;
const MIN_POINTS = 4;

export const makeKey = (x, y) => `${x},${y}`;
export const axialDistance = (x, y) => Math.max(Math.abs(x), Math.abs(y), Math.abs(x + y));

export function latticeToPixel(origin, step, x, y) {
  return {
    x: origin.x + step * (SQRT3 / 2) * x,
    y: origin.y + step * (x / 2 + y),
  };
}

function median(values) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function quantile(values, q) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
}

function iou(a, b) {
  const ax1 = a.x - a.w / 2, ay1 = a.y - a.h / 2;
  const ax2 = a.x + a.w / 2, ay2 = a.y + a.h / 2;
  const bx1 = b.x - b.w / 2, by1 = b.y - b.h / 2;
  const bx2 = b.x + b.w / 2, by2 = b.y + b.h / 2;
  const iw = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1));
  const ih = Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
  const inter = iw * ih;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

function validDetection(d) {
  return d && [d.x, d.y, d.w, d.h, d.score].every(Number.isFinite) &&
    d.w > 0 && d.h > 0 && typeof d.cls === "string" && d.cls.length > 0;
}

function sameCell(a, b, iouThreshold, centerTolerance) {
  if (iou(a, b) >= iouThreshold) return true;
  const averageW = (a.w + b.w) / 2;
  const averageH = (a.h + b.h) / 2;
  return averageW > 0 && averageH > 0 &&
    Math.abs(a.x - b.x) <= centerTolerance * averageW &&
    Math.abs(a.y - b.y) <= centerTolerance * averageH;
}

function classPriority(name, aspects, freeClass) {
  if (name === freeClass) return 1;
  return aspects.has(name) ? 3 : 2;
}

// Collapse overlapping detections of different classes into one object per cell.
// An aspect always beats free_hex, even when free_hex has a higher confidence.
export function mergeDetections(detections, { aspects = [], freeClass = "free_hex", iouThreshold = 0.45, centerTolerance = 0.35 } = {}) {
  const knownAspects = aspects instanceof Set ? aspects : new Set(aspects);
  const sorted = detections.filter(validDetection).sort((a, b) => b.score - a.score);
  const clusters = [];
  for (const detection of sorted) {
    let cluster = clusters.find(c => c.members.some(m => sameCell(m, detection, iouThreshold, centerTolerance)));
    if (!cluster) {
      cluster = { members: [] };
      clusters.push(cluster);
    }
    cluster.members.push(detection);
  }
  return clusters.map(({ members }) => {
    const winner = members.reduce((best, m) => {
      const p = classPriority(m.cls, knownAspects, freeClass), bp = classPriority(best.cls, knownAspects, freeClass);
      return p > bp || (p === bp && m.score > best.score) ? m : best;
    });
    return {
      x: winner.x, y: winner.y, w: winner.w, h: winner.h,
      cls: winner.cls, score: winner.score,
      members: members.map(m => ({ cls: m.cls, score: m.score, x: m.x, y: m.y, w: m.w, h: m.h })),
    };
  });
}

function estimateStep(points) {
  if (points.length < 2) return null;
  const nearest = points.map((p, i) => {
    let best = Infinity;
    for (let j = 0; j < points.length; j++) {
      if (i === j) continue;
      const distance = Math.hypot(p.x - points[j].x, p.y - points[j].y);
      if (distance > 1e-6 && distance < best) best = distance;
    }
    return best;
  }).filter(Number.isFinite);
  const initial = median(nearest);
  if (!(initial > 0)) return null;

  const pairDistances = [];
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const distance = Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y);
      if (Math.abs(distance - initial) <= initial * 0.2) pairDistances.push(distance);
    }
  }
  return pairDistances.length >= 2 ? median(pairDistances) : initial;
}

function assignPoint(point, origin, step) {
  const xf = (point.x - origin.x) / (step * SQRT3 / 2);
  const yf = (point.y - origin.y) / step - xf / 2;
  const x = Math.round(xf), y = Math.round(yf);
  const predicted = latticeToPixel(origin, step, x, y);
  return { ax: x, ay: y, residual: Math.hypot(point.x - predicted.x, point.y - predicted.y) };
}

// Fit step and phase of the lattice. Each detection is tried as a phase seed:
// a real cell gives small residuals for the whole field, a false positive does not.
export function fitLattice(points, { maxRadius = 4, tolerance = ROUNDING_TOLERANCE } = {}) {
  const usable = points.filter(p => [p.x, p.y].every(Number.isFinite));
  if (usable.length < 2) return null;
  let step = estimateStep(usable);
  if (!(step > 0)) return null;

  let best = null;
  for (const seed of usable) {
    const residuals = usable.map(p => assignPoint(p, seed, step).residual);
    const score = quantile(residuals, 0.5) + quantile(residuals, 0.75) * 0.1;
    if (!best || score < best.score) best = { origin: { x: seed.x, y: seed.y }, score };
  }
  if (!best) return null;
  let origin = best.origin;

  // Refine origin and step by least squares on points close to lattice nodes.
  for (let iteration = 0; iteration < 4; iteration++) {
    const assigned = usable.map(p => ({ p, ...assignPoint(p, origin, step) }));
    const inliers = assigned.filter(a => a.residual <= step * tolerance);
    if (inliers.length < 2) break;
    const meanPx = inliers.reduce((s, a) => s + a.p.x, 0) / inliers.length;
    const meanPy = inliers.reduce((s, a) => s + a.p.y, 0) / inliers.length;
    const ds = inliers.map(a => ({ x: a.ax * SQRT3 / 2, y: a.ax / 2 + a.ay }));
    const meanDx = ds.reduce((s, d) => s + d.x, 0) / ds.length;
    const meanDy = ds.reduce((s, d) => s + d.y, 0) / ds.length;
    let num = 0, den = 0;
    inliers.forEach((a, i) => {
      num += (a.p.x - meanPx) * (ds[i].x - meanDx) + (a.p.y - meanPy) * (ds[i].y - meanDy);
      den += (ds[i].x - meanDx) ** 2 + (ds[i].y - meanDy) ** 2;
    });
    if (den < 1e-9) break;
    const nextStep = Math.min(step * 2, Math.max(step * 0.5, num / den));
    if (!(nextStep > 0)) break;
    const nextOrigin = { x: meanPx - nextStep * meanDx, y: meanPy - nextStep * meanDy };
    if (Math.abs(nextStep - step) < step * 1e-4 &&
        Math.hypot(nextOrigin.x - origin.x, nextOrigin.y - origin.y) < step * 1e-4) {
      step = nextStep;
      origin = nextOrigin;
      break;
    }
    step = nextStep;
    origin = nextOrigin;
  }

  const assigned = usable.map(p => ({ ...p, ...assignPoint(p, origin, step) }));
  const threshold = Math.max(step * tolerance, 1.5);

  // Translation is arbitrary for a finite subset. Choose the lattice centre
  // that keeps the largest number of inliers inside the maxRadius hexagon.
  // This centres the field on the main group instead of the min/max bounding
  // box, so a single far false positive cannot pull the centre away and push
  // most real cells outside the radius. Ties prefer a tighter centre.
  const inliers = assigned.filter(a => a.residual <= threshold);
  if (inliers.length < 2) return null;
  const deltas = [];
  for (let dx = -maxRadius; dx <= maxRadius; dx++) {
    for (let dy = -maxRadius; dy <= maxRadius; dy++) {
      if (axialDistance(dx, dy) <= maxRadius) deltas.push([dx, dy]);
    }
  }
  let bestShift = null;
  const seenShifts = new Set();
  for (const a of inliers) {
    for (const [dx, dy] of deltas) {
      // Candidate centre c = a + delta; new coordinates are old - c.
      const tx = -(a.ax + dx), ty = -(a.ay + dy);
      const shiftKey = tx + "," + ty;
      if (seenShifts.has(shiftKey)) continue;
      seenShifts.add(shiftKey);
      let count = 0, maxDistance = 0, totalDistance = 0;
      for (const b of inliers) {
        const distance = axialDistance(b.ax + tx, b.ay + ty);
        if (distance > maxRadius) continue;
        count++;
        if (distance > maxDistance) maxDistance = distance;
        totalDistance += distance;
      }
      const candidate = { tx, ty, count, maxDistance, totalDistance };
      if (!bestShift || candidate.count > bestShift.count ||
          (candidate.count === bestShift.count &&
           (candidate.maxDistance < bestShift.maxDistance ||
            (candidate.maxDistance === bestShift.maxDistance &&
             candidate.totalDistance < bestShift.totalDistance)))) {
        bestShift = candidate;
      }
    }
  }
  if (!bestShift) return null;
  // New key = old axial + shift. Move the origin by the opposite shift so
  // latticeToPixel(origin, step, x, y) reproduces the original pixel centre.
  origin = latticeToPixel(origin, step, -bestShift.tx, -bestShift.ty);

  const accepted = [], rejected = [];
  for (const a of assigned) {
    if (a.residual > threshold) {
      rejected.push({ ...a, reason: "offset" });
      continue;
    }
    const x = a.ax + bestShift.tx, y = a.ay + bestShift.ty;
    if (axialDistance(x, y) > maxRadius) {
      rejected.push({ ...a, x, y, reason: "outside" });
      continue;
    }
    accepted.push({ ...a, px: a.x, py: a.y, x, y });
  }
  return { step, origin, accepted, rejected, tolerance: threshold };
}

function convexHull(points) {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (sorted.length <= 2) return sorted;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), p) <= 0) upper.pop();
    upper.push(p);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

function insideConvexPolygon(point, hull, epsilon = 0.5) {
  if (hull.length < 3) return false;
  let sign = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const distance = ((b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x)) / length;
    if (Math.abs(distance) <= epsilon) continue;
    if (sign === 0) sign = Math.sign(distance);
    else if (Math.sign(distance) !== sign) return false;
  }
  return true;
}

const STATE_PRIORITY = { aspect: 3, unsupported: 2, free: 1 };

// Turn final YOLO boxes into a complete R3..R5 layout.
// Unsupported aspects stay occupied obstacles; missing cells are either
// marked as unknown or left inactive.
export function reconstructLayout(detections, {
  aspects = [], freeClass = "free_hex", scriptClass = "script",
  maxRadius = 4, minStep = 0,
} = {}) {
  const knownAspects = aspects instanceof Set ? aspects : new Set(aspects);
  const usable = detections.filter(d => d.cls !== scriptClass);
  const merged = mergeDetections(usable, { aspects: knownAspects, freeClass });
  if (merged.length < MIN_POINTS) {
    return { ok: false, error: "Недостаточно распознанных клеток для определения сетки", merged, cells: [], counts: {} };
  }
  const fit = fitLattice(merged, { maxRadius });
  if (!fit || fit.accepted.length < MIN_POINTS || !(fit.step >= minStep)) {
    return { ok: false, error: "Не удалось определить гексагональную сетку", merged, cells: [], counts: {} };
  }

  const detected = new Map();
  for (const a of fit.accepted) {
    const state = a.cls === freeClass ? "free" : knownAspects.has(a.cls) ? "aspect" : "unsupported";
    const key = makeKey(a.x, a.y);
    const candidate = {
      key, x: a.x, y: a.y, state, cls: a.cls, score: a.score, residual: a.residual,
      cx: a.px, cy: a.py, w: a.w, h: a.h, detected: true,
    };
    const existing = detected.get(key);
    if (!existing || STATE_PRIORITY[state] > STATE_PRIORITY[existing.state] ||
        (STATE_PRIORITY[state] === STATE_PRIORITY[existing.state] && candidate.score > existing.score)) {
      detected.set(key, candidate);
    }
  }

  let radius = 2;
  for (const cell of detected.values()) radius = Math.max(radius, axialDistance(cell.x, cell.y));
  radius = Math.min(radius, maxRadius);

  // Script marks also occur outside the board. Only match them after fitting
  // the grid so they cannot move the origin or enlarge the radius.
  const scripts = detections.filter(d => validDetection(d) && d.cls === scriptClass);
  const blocked = new Set();
  for (const mark of scripts) {
    const { ax, ay, residual } = assignPoint(mark, fit.origin, fit.step);
    if (residual > fit.tolerance || axialDistance(ax, ay) > radius) continue;
    const key = makeKey(ax, ay);
    // Keep occupied cells, but never trust a conflicting free_hex.
    const cell = detected.get(key);
    if (cell && cell.state !== "free") continue;
    detected.delete(key);
    blocked.add(key);
  }

  // The hull only determines where to show a question mark.
  const hull = convexHull([...detected.values()].map(c => ({ x: c.cx, y: c.cy })));
  const cells = new Map(detected);
  const epsilon = Math.max(fit.step * 0.08, 1);
  for (let x = -radius; x <= radius; x++) {
    const yMin = Math.max(-radius, -radius - x);
    const yMax = Math.min(radius, radius - x);
    for (let y = yMin; y <= yMax; y++) {
      const key = makeKey(x, y);
      if (cells.has(key)) continue;
      const center = latticeToPixel(fit.origin, fit.step, x, y);
      let neighbours = 0;
      for (const [dx, dy] of DIRECTIONS) {
        if (detected.has(makeKey(x + dx, y + dy))) neighbours++;
      }
      const uncertain = neighbours >= 3 && insideConvexPolygon(center, hull, epsilon);
      const state = blocked.has(key) ? "blocked" : uncertain ? "unknown" : "missing";
      cells.set(key, { key, x, y, state, cls: null, cx: center.x, cy: center.y, detected: false });
    }
  }

  const list = [...cells.values()].sort((a, b) => a.x - b.x || a.y - b.y);
  const counts = {
    merged: merged.length, detected: detected.size,
    aspects: list.filter(c => c.state === "aspect").length,
    free: list.filter(c => c.state === "free").length,
    unknown: list.filter(c => c.state === "unknown").length,
    scripts: scripts.length, blocked: blocked.size,
    unsupported: list.filter(c => c.state === "unsupported").length,
    rejected: fit.rejected.length,
  };
  return {
    ok: true, radius, step: fit.step, origin: fit.origin, tolerance: fit.tolerance,
    cells: list, hull, merged, detected: [...detected.values()], rejected: fit.rejected, counts,
  };
}

// Convert a reconstruction into the serialisable field-state arrays.
export function toFieldState(layout) {
  const activeCells = [], aspectCells = [], unknownCells = [], unsupportedCells = [];
  for (const cell of layout.cells) {
    if (cell.detected && cell.state === "aspect") {
      activeCells.push(cell.key);
      aspectCells.push(`${cell.key}:${cell.cls}`);
    } else if (cell.detected && cell.state === "free") {
      activeCells.push(cell.key);
    } else if (cell.state === "unknown") {
      unknownCells.push(cell.key);
    } else if (cell.state === "unsupported") {
      unsupportedCells.push(`${cell.key}:${cell.cls}`);
    }
  }
  return { radius: layout.radius, activeCells, aspectCells, unknownCells, unsupportedCells };
}
