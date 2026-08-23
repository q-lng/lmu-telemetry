import zlib from 'node:zlib';

// LMU/rFactor2 .mas track content files: a container of several
// independently zlib-compressed (RFC 1950) resources — textures, materials,
// and, for a track's .mas, the plain-text INI-like track definition
// (sections like [Waypoint], [Features]...) — preceded by a proprietary
// binary header of variable size (seen ranging from ~400 bytes to several KB
// across different files — not fixed, must be located dynamically). Scans
// for a valid zlib header (CMF byte 0x78, with the CMF*256+FLG checksum
// divisible by 31) and actually attempts inflation at each candidate rather
// than stopping at the first 0x78 byte — large files can contain incidental
// 0x78 bytes before a real stream that look like a valid header but fail to
// inflate. Crucially, the FIRST stream that inflates successfully isn't
// necessarily the right one either: a real Silverstone .mas has 12 separate
// valid streams, with the waypoint text only in the 5th — so every
// successfully-inflated candidate is checked for actual waypoint content
// before being accepted, rather than returning on the first successful
// inflation.
export function extractMasContent(data: Buffer): Buffer {
  for (let i = 0; i < data.length - 1; i++) {
    if (data[i] !== 0x78) continue;
    const cmf = data[i];
    const flg = data[i + 1];
    if ((cmf & 0x0f) !== 8 || (cmf * 256 + flg) % 31 !== 0) continue;
    let out: Buffer;
    try {
      out = zlib.inflateSync(data.subarray(i));
    } catch {
      continue;
    }
    if (out.includes('wp_pos=')) return out;
  }
  throw new Error('NO_ZLIB_STREAM');
}

export type MapStyle = 'band' | 'edges';

interface RawWaypoint {
  pos: [number, number, number];
  perp: [number, number, number];
  widthLeft: number;
  widthRight: number;
  /** Lateral offset from centerline for the "FASTEST" named AI path (see
   * [Features]'s definepath=FASTEST/pathtime) — the game's own ideal/fastest
   * racing line, distinct from LEFT/RIGHT/BLOCK/FAST_ALT. */
  fastestOffset: number;
}

const WP_POS_RE = /wp_pos=\(([-\d.]+),\s*([-\d.]+),\s*([-\d.]+)\)/;
const WP_PERP_RE = /wp_perp=\(([-\d.]+),\s*([-\d.]+),\s*([-\d.]+)\)/;
const WP_BRANCH_RE = /wp_branchID=\((\d+)\)/;
const WP_WIDTH_RE = /wp_width=\(([-\d.]+),\s*([-\d.]+),/;
const WP_FASTEST_RE = /wp_pathinfo2=\(0,\s*([-\d.]+),/;

/** Parses the decompressed .mas text for the main track's [Waypoint]
 * entries (branchID 0 — pit lane/garage connectors are ignored). Each
 * waypoint is its own block of fields starting at a "wp_pos=" line —
 * parsed block by block (rather than flat-matching each field across the
 * whole text and assuming matching counts/order line up) since it's the
 * only approach that doesn't silently misalign if a track's waypoint
 * fields ever come in a different shape.
 *
 * wp_pos is (x, y, z) in the game's world coordinates (Y = elevation, X/Z =
 * ground plane) — the exact centerline of the road (confirmed: averaging
 * wp_width's road-left minus road-right across a full lap comes out ~0,
 * i.e. no systematic offset). wp_perp is the lateral (across-track) unit
 * vector at that point, used together with wp_width's road-left/road-right
 * distances to derive the actual track edges for the 'edges' map style, and
 * with wp_pathinfo2's FASTEST-path offset for the separate ideal-line
 * overlay (see generateIdealLineSvg).
 *
 * The coordinate mapping is (world X, -Z) -> (map x, y) — confirmed correct
 * by fitting every axis/sign combination as a rigid similarity transform
 * (rotation + uniform scale + translation, via ICP) against real Silverstone
 * GPS data, matched against the trace's own SCREEN-space representation
 * (frontend/src/trackMapDraw.ts's toXY deliberately Y-flips latitude for a
 * north-up display — the .mas side has to be compared against that same
 * flipped frame, not raw signed-degree math, or the fit looks wrong when
 * it isn't). Against that correct reference frame, (X, -Z) lands at scale
 * 1.0028, rotation -0.01°, 4m RMS residual (GPS noise floor); every other
 * sign/axis combination, including plain (X, Z), lands 30-150m off. (An
 * earlier pass "fixed" this to (X, Z) after validating against the wrong,
 * unflipped frame — reverted once checked against the real one.) */
export function parseMasWaypoints(text: string): RawWaypoint[] {
  const startIndices: number[] = [];
  const posMarker = /wp_pos=/g;
  let m: RegExpExecArray | null;
  while ((m = posMarker.exec(text))) startIndices.push(m.index);

  const track: RawWaypoint[] = [];
  for (let i = 0; i < startIndices.length; i++) {
    const block = text.slice(startIndices[i], i + 1 < startIndices.length ? startIndices[i + 1] : text.length);
    const pos = block.match(WP_POS_RE);
    const perp = block.match(WP_PERP_RE);
    const branch = block.match(WP_BRANCH_RE);
    const width = block.match(WP_WIDTH_RE);
    if (!pos || !perp || !branch || !width || Number(branch[1]) !== 0) continue;
    const fastest = block.match(WP_FASTEST_RE);
    track.push({
      pos: [Number(pos[1]), Number(pos[2]), Number(pos[3])],
      perp: [Number(perp[1]), Number(perp[2]), Number(perp[3])],
      widthLeft: Number(width[1]),
      widthRight: Number(width[2]),
      fastestOffset: fastest ? Number(fastest[1]) : 0,
    });
  }
  return track;
}

type Point = [number, number];

function toMapPoint(x: number, z: number): Point {
  return [x, -z];
}

/** A waypoint's road edge, offset from its centerline position along its
 * own lateral (perpendicular) direction — computed in world space first,
 * then projected, so it's the exact same (x, -z) mapping as the centerline
 * itself, just applied to an offset point instead of the raw position. */
function edgePoint(w: RawWaypoint, offset: number): Point {
  const [px, , pz] = w.perp;
  return toMapPoint(w.pos[0] + px * offset, w.pos[2] + pz * offset);
}

function centerPoint(w: RawWaypoint): Point {
  return toMapPoint(w.pos[0], w.pos[2]);
}

/** The map's true track-edge bounding box, in real-world meters (no padding
 * — see computeViewBox below for the padded version used to render the
 * actual SVG). Persisted alongside the generated map (see admin.ts's
 * map-from-mas route) so the calibration tool can compare its AREA against
 * the reference lap's own GPS bounding box area to compute an exact scale
 * factor.
 *
 * Comparing total lengths (e.g. lap perimeter vs "Lap Dist") doesn't work
 * for this — both describe the same real track and always come out ~equal,
 * telling you nothing about the actual bug: the map image is contain-fit
 * into the GPS TRACE's own bounding box for display, which is the *driven
 * line's* envelope (a real lap rarely touches every track edge everywhere),
 * not the *track edges'* envelope the .mas geometry describes. Those two
 * boxes are a similar shape but a different absolute size — confirmed
 * needing a manual 1.07x scale correction on a real track.
 *
 * Area (rather than width/height individually) is used because it's
 * rotation-invariant: the GPS box and the .mas box aren't necessarily
 * oriented the same way (that's what the separate rotation calibration is
 * for), so "width vs width" isn't a meaningful comparison, but scale² =
 * area ratio holds regardless of the relative rotation between the two. */
export function computeTrackBoundingBoxMeters(track: RawWaypoint[]): { width: number; height: number } {
  const left = track.map((w) => edgePoint(w, w.widthLeft));
  const right = track.map((w) => edgePoint(w, -w.widthRight));
  const allPoints = [...left, ...right];
  const xs = allPoints.map(([x]) => x);
  const ys = allPoints.map(([, y]) => y);
  return { width: Math.max(...xs) - Math.min(...xs) || 1, height: Math.max(...ys) - Math.min(...ys) || 1 };
}

function closedPathData(points: Point[]): string {
  const [fx, fy] = points[0];
  const rest = points
    .slice(1)
    .map(([x, y]) => `L ${x.toFixed(2)} ${y.toFixed(2)}`)
    .join(' ');
  return `M ${fx.toFixed(2)} ${fy.toFixed(2)} ${rest} Z`;
}

const PADDING_RATIO = 0.03;

interface ViewBox {
  minX: number;
  minY: number;
  width: number;
  height: number;
  minSpan: number;
}

/** Shared by generateTrackMapSvg and generateIdealLineSvg so both SVGs
 * generated from the same .mas upload share the exact same viewBox — the
 * ideal-line overlay is drawn using the map's own calibration (rotation/
 * position/scale) rather than having its own, so the two need to be
 * pixel-for-pixel co-registered rather than merely close. */
function computeViewBox(track: RawWaypoint[]): ViewBox {
  const left = track.map((w) => edgePoint(w, w.widthLeft));
  const right = track.map((w) => edgePoint(w, -w.widthRight));
  const allPoints = [...left, ...right];
  const xs = allPoints.map(([x]) => x);
  const ys = allPoints.map(([, y]) => y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const width = maxX - minX || 1;
  const height = maxY - minY || 1;
  const minSpan = Math.min(width, height);
  const pad = Math.max(minSpan * PADDING_RATIO, 5);
  return { minX: minX - pad, minY: minY - pad, width: width + pad * 2, height: height + pad * 2, minSpan };
}

function svgTag(viewBox: ViewBox, body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox.minX.toFixed(2)} ${viewBox.minY.toFixed(2)} ${viewBox.width.toFixed(2)} ${viewBox.height.toFixed(2)}" width="${viewBox.width.toFixed(0)}" height="${viewBox.height.toFixed(0)}">
${body}
</svg>
`;
}

const CENTERLINE_WIDTH_RATIO = 0.003;
const CENTERLINE_OUTLINE_EXTRA_RATIO = 0.002;
// The real road width (wp_width) varies enough along a lap — pit entries,
// runoff, curbs — that filling the true left/right edges reads as bumpy and
// inconsistent rather than like a clean track outline. 'band' instead
// thickens the centerline itself by a fixed amount, uniform for the whole
// lap, which looks like a proper road without chasing every real width
// fluctuation.
const THICK_CENTERLINE_WIDTH_RATIO = 0.018;
const THICK_CENTERLINE_OUTLINE_EXTRA_RATIO = 0.008;

/** Renders the parsed waypoints as a map image — either a thick uniform
 * centerline stroke ('band', the default — real per-point wp_width reads as
 * bumpy/inconsistent, so this is a fixed thickness instead) or the true
 * left/right edges plus a thin centerline ('edges', no fill). Either way
 * it's the same flat white/black-outline look every uploaded map is
 * expected to have. */
export function generateTrackMapSvg(track: RawWaypoint[], style: MapStyle = 'band'): string {
  if (track.length < 3) throw new Error('NO_TRACK_WAYPOINTS');
  const viewBox = computeViewBox(track);
  const { minSpan } = viewBox;
  const parts: string[] = [];

  if (style === 'band') {
    const lineWidth = minSpan * THICK_CENTERLINE_WIDTH_RATIO;
    const outlineWidth = lineWidth + minSpan * THICK_CENTERLINE_OUTLINE_EXTRA_RATIO * 2;
    const centerPath = closedPathData(track.map(centerPoint));
    parts.push(`<path d="${centerPath}" fill="none" stroke="#000000" stroke-width="${outlineWidth.toFixed(2)}" stroke-linejoin="round" />`);
    parts.push(`<path d="${centerPath}" fill="none" stroke="#ffffff" stroke-width="${lineWidth.toFixed(2)}" stroke-linejoin="round" />`);
  } else {
    const left = track.map((w) => edgePoint(w, w.widthLeft));
    const right = track.map((w) => edgePoint(w, -w.widthRight));
    const lineWidth = minSpan * CENTERLINE_WIDTH_RATIO;
    const outlineWidth = lineWidth + minSpan * CENTERLINE_OUTLINE_EXTRA_RATIO * 2;
    for (const pts of [left, right]) {
      parts.push(`<path d="${closedPathData(pts)}" fill="none" stroke="#000000" stroke-width="${outlineWidth.toFixed(2)}" stroke-linejoin="round" />`);
    }
    for (const pts of [left, right]) {
      parts.push(`<path d="${closedPathData(pts)}" fill="none" stroke="#ffffff" stroke-width="${lineWidth.toFixed(2)}" stroke-linejoin="round" />`);
    }
    const centerPath = closedPathData(track.map(centerPoint));
    parts.push(`<path d="${centerPath}" fill="none" stroke="#000000" stroke-width="${(outlineWidth * 0.6).toFixed(2)}" stroke-linejoin="round" />`);
    parts.push(`<path d="${centerPath}" fill="none" stroke="#ffffff" stroke-width="${(lineWidth * 0.6).toFixed(2)}" stroke-linejoin="round" />`);
  }

  return svgTag(viewBox, parts.join('\n'));
}

/** End-to-end: raw uploaded .mas file bytes -> ready-to-serve SVG string. */
export function buildTrackMapSvgFromMas(masBuffer: Buffer, style: MapStyle = 'band'): string {
  const decompressed = extractMasContent(masBuffer);
  const track = parseMasWaypoints(decompressed.toString('utf8'));
  return generateTrackMapSvg(track, style);
}

export const DEFAULT_IDEAL_LINE_COLOR = '#ff6d00';
const IDEAL_LINE_WIDTH_RATIO = 0.004;
const IDEAL_LINE_STROKE_RE = /stroke="(#[0-9a-fA-F]{3,8})"/;
const IDEAL_LINE_STROKE_WIDTH_RE = /stroke-width="([\d.]+)"/;

/** The game's own ideal/fastest racing line (the "FASTEST" named AI path),
 * as a standalone SVG — kept separate from the map itself so it can be
 * toggled and recolored independently. Uses the exact same viewBox as
 * generateTrackMapSvg's output for the same track, so it can be drawn with
 * the map's own calibration transform (see trackMapDraw.ts) rather than
 * needing its own rotation/position/scale. */
export function generateIdealLineSvg(track: RawWaypoint[], color: string = DEFAULT_IDEAL_LINE_COLOR): string {
  if (track.length < 3) throw new Error('NO_TRACK_WAYPOINTS');
  const viewBox = computeViewBox(track);
  const lineWidth = viewBox.minSpan * IDEAL_LINE_WIDTH_RATIO;
  const path = closedPathData(track.map((w) => edgePoint(w, w.fastestOffset)));
  return svgTag(viewBox, `<path d="${path}" fill="none" stroke="${color}" stroke-width="${lineWidth.toFixed(2)}" stroke-linejoin="round" />`);
}

/** Reads back the color an ideal-line SVG (as generated above) was last
 * saved with — so the backend doesn't need a separate DB column just to
 * track it, and the frontend can show the current color in its picker. */
export function extractIdealLineColor(svg: string): string | null {
  return svg.match(IDEAL_LINE_STROKE_RE)?.[1] ?? null;
}

/** Swaps an ideal-line SVG's stroke color without needing the original .mas
 * geometry again — there's exactly one colored stroke in the file. */
export function recolorIdealLineSvg(svg: string, color: string): string {
  return svg.replace(IDEAL_LINE_STROKE_RE, `stroke="${color}"`);
}

/** Reads back the stroke width an ideal-line SVG was last saved with — same
 * derive-from-file approach as the color, no separate DB column needed. The
 * admin can adjust this directly (a slider, not a fixed ratio) since the
 * "right" width to actually see the line clearly varies enough per track
 * that no single ratio-of-track-span looked right for every one of them. */
export function extractIdealLineWidth(svg: string): number | null {
  const match = svg.match(IDEAL_LINE_STROKE_WIDTH_RE);
  return match ? Number(match[1]) : null;
}

/** Resizes an ideal-line SVG's stroke width in place — same rationale as
 * recolorIdealLineSvg, just the other adjustable attribute. */
export function resizeIdealLineSvg(svg: string, width: number): string {
  return svg.replace(IDEAL_LINE_STROKE_WIDTH_RE, `stroke-width="${width}"`);
}
