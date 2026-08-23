import { computeTraceBox } from './trackMapDraw';

// Plain [re, im] tuples — no complex-number type in the standard lib, and a
// tiny local helper set is simpler than a dependency for this one page.
type Cx = [number, number];

function cAdd(a: Cx, b: Cx): Cx {
  return [a[0] + b[0], a[1] + b[1]];
}
function cSub(a: Cx, b: Cx): Cx {
  return [a[0] - b[0], a[1] - b[1]];
}
function cMul(a: Cx, b: Cx): Cx {
  return [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
}
function cConj(a: Cx): Cx {
  return [a[0], -a[1]];
}
function cScale(a: Cx, s: number): Cx {
  return [a[0] * s, a[1] * s];
}
function cAbs(a: Cx): number {
  return Math.hypot(a[0], a[1]);
}
function cDiv(a: Cx, b: Cx): Cx {
  const d = b[0] * b[0] + b[1] * b[1];
  return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d];
}

/** Nearest point on a closed polyline to `pt` (point-to-segment, not just
 * nearest vertex), plus the squared distance. */
function nearestOnPolyline(pt: Cx, poly: Cx[]): { proj: Cx; d2: number } {
  let bestD2 = Infinity;
  let bestProj: Cx = poly[0];
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const ab2 = abx * abx + aby * aby;
    let t = 0;
    if (ab2 > 0) {
      t = ((pt[0] - a[0]) * abx + (pt[1] - a[1]) * aby) / ab2;
      t = Math.max(0, Math.min(1, t));
    }
    const projX = a[0] + t * abx;
    const projY = a[1] + t * aby;
    const dx = pt[0] - projX;
    const dy = pt[1] - projY;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestProj = [projX, projY];
    }
  }
  return { proj: bestProj, d2: bestD2 };
}

/** Best-fit similarity transform (rotation + uniform scale + translation —
 * no reflection) minimizing sum|tgt_i - (a*src_i+b)|^2. Closed-form complex
 * linear regression, not iterative — the outer ICP loop iterates the
 * correspondences (which src point matches which tgt point), not this fit
 * itself. */
function fitSimilarity(src: Cx[], tgt: Cx[]): { a: Cx; b: Cx } {
  const n = src.length;
  let meanS: Cx = [0, 0];
  let meanT: Cx = [0, 0];
  for (let i = 0; i < n; i++) {
    meanS = cAdd(meanS, src[i]);
    meanT = cAdd(meanT, tgt[i]);
  }
  meanS = cScale(meanS, 1 / n);
  meanT = cScale(meanT, 1 / n);

  const u = src.map((s) => cSub(s, meanS));
  const v = tgt.map((t) => cSub(t, meanT));

  let num: Cx = [0, 0];
  let den = 0;
  for (let i = 0; i < n; i++) {
    num = cAdd(num, cMul(u[i], cConj(v[i])));
    den += u[i][0] * u[i][0] + u[i][1] * u[i][1];
  }
  const a = cScale(num, 1 / den);
  const b = cSub(meanT, cMul(a, meanS));
  return { a, b };
}

export interface MasSvgGeometry {
  points: [number, number][];
  viewBox: { minX: number; minY: number; width: number; height: number };
}

/** Extracts the centerline points and viewBox directly from a generated
 * track map SVG's own markup — the same points/units masTrack.ts wrote them
 * in (real-world meters, post toMapPoint), no separate data channel needed. */
export function parseMasSvgGeometry(svgText: string): MasSvgGeometry | null {
  const vbMatch = svgText.match(/viewBox="([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+)"/);
  const pathMatch = svgText.match(/<path d="([^"]+)"/);
  if (!vbMatch || !pathMatch) return null;
  const [minX, minY, width, height] = vbMatch.slice(1, 5).map(Number);
  const nums = pathMatch[1].match(/-?\d+\.\d+/g) ?? [];
  const points: [number, number][] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    points.push([Number(nums[i]), Number(nums[i + 1])]);
  }
  if (points.length < 3) return null;
  return { points, viewBox: { minX, minY, width, height } };
}

export interface AutoCalibrationResult {
  rotationDeg: number;
  offsetX: number;
  offsetY: number;
  scale: number;
  /** Residual fit error in canvas pixels (at the canvasWidth/Height passed
   * in) — sub-pixel means the two shapes coincide almost exactly; a residual
   * of several pixels or more usually means the reference lap is noisy or
   * the .mas/session don't actually match. */
  rmsPx: number;
}

/** Solves for the exact rotation/scale/offset that makes the .mas map's own
 * geometry coincide with the reference lap's real GPS trace — an ICP
 * (Iterative Closest Point) similarity-transform fit directly in canvas-
 * pixel space (the trace's own lat/lon -> pixel mapping, via the same
 * computeTraceBox the renderer uses), not a bounding-box heuristic. Once
 * fitted, the resulting pixel-space transform is converted into the
 * calibration fields by inverting exactly how drawTrackMap's contain-fit +
 * rotate/translate actually place the map image — not a separate geometric
 * theory, the same math run backwards. */
export function computeAutoCalibration(
  masGeometry: MasSvgGeometry,
  mapNaturalWidth: number,
  mapNaturalHeight: number,
  canvasWidth: number,
  canvasHeight: number,
  lat: number[],
  lon: number[],
): AutoCalibrationResult | null {
  if (lat.length === 0 || mapNaturalWidth <= 0 || mapNaturalHeight <= 0) return null;

  const { toXY, boxWidth, boxHeight } = computeTraceBox(canvasWidth, canvasHeight, lat, lon);
  const gpsPx: Cx[] = lat.map((la, i) => toXY(la, lon[i]) as Cx);
  const masPx: Cx[] = masGeometry.points.map(([x, y]) => [x, y] as Cx);
  const n = masPx.length;
  const ng = gpsPx.length;

  let meanMas: Cx = [0, 0];
  for (const p of masPx) meanMas = cAdd(meanMas, p);
  meanMas = cScale(meanMas, 1 / n);
  let meanGps: Cx = [0, 0];
  for (const p of gpsPx) meanGps = cAdd(meanGps, p);
  meanGps = cScale(meanGps, 1 / ng);

  // A good initial scale guess matters — mas points are in real-world meters
  // (hundreds to thousands) while gps points are already in canvas pixels
  // (tens to hundreds), wildly different absolute scales. Starting from
  // scale=1 gets ICP stuck comparing points that aren't remotely near each
  // other; the ratio of bounding-box spans is a much better starting point.
  const masXs = masPx.map((p) => p[0]);
  const masYs = masPx.map((p) => p[1]);
  const masSpan = Math.max(Math.max(...masXs) - Math.min(...masXs), Math.max(...masYs) - Math.min(...masYs));
  const gpsXs = gpsPx.map((p) => p[0]);
  const gpsYs = gpsPx.map((p) => p[1]);
  const gpsSpan = Math.max(Math.max(...gpsXs) - Math.min(...gpsXs), Math.max(...gpsYs) - Math.min(...gpsYs));
  if (masSpan <= 0 || gpsSpan <= 0) return null;
  const initScale = gpsSpan / masSpan;

  let A: Cx = [initScale, 0];
  let B: Cx = cSub(meanGps, cMul(A, meanMas));
  let rmsPx = Infinity;

  for (let iter = 0; iter < 15; iter++) {
    const transformed = masPx.map((p) => cAdd(cMul(A, p), B));
    const src: Cx[] = [];
    const tgt: Cx[] = [];
    let totalD2 = 0;
    for (const gp of gpsPx) {
      const { proj, d2 } = nearestOnPolyline(gp, transformed);
      src.push(cDiv(cSub(proj, B), A));
      tgt.push(gp);
      totalD2 += d2;
    }
    rmsPx = Math.sqrt(totalD2 / ng);
    const fit = fitSimilarity(src, tgt);
    A = fit.a;
    B = fit.b;
  }

  // Invert drawTrackMap's own placement math: a mas-space point p is drawn
  // at canvas position A_render*p + B_render, where A_render's magnitude is
  // contain-fit's own base size (which depends on the imgAspect vs boxAspect
  // branch) times mapCalibration.scale, and A_render's phase is
  // mapCalibration.rotationDeg. Solve for the calibration fields that make
  // drawTrackMap's A_render/B_render equal this fit's A/B.
  const imgAspect = mapNaturalWidth / mapNaturalHeight;
  const boxAspect = boxWidth / boxHeight;
  const containFitWidth = imgAspect > boxAspect ? boxWidth : boxHeight * imgAspect;
  const baseScalePerCalibrationScale = containFitWidth / mapNaturalWidth;

  const scale = cAbs(A) / baseScalePerCalibrationScale;
  const rotationDeg = (Math.atan2(A[1], A[0]) * 180) / Math.PI;

  const svgCenter: Cx = [masGeometry.viewBox.minX + masGeometry.viewBox.width / 2, masGeometry.viewBox.minY + masGeometry.viewBox.height / 2];
  const center = cAdd(B, cMul(A, svgCenter));
  const offsetX = (center[0] - canvasWidth / 2) / boxWidth;
  const offsetY = (center[1] - canvasHeight / 2) / boxHeight;

  return { rotationDeg, offsetX, offsetY, scale, rmsPx };
}
