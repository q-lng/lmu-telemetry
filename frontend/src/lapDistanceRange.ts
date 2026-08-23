import type { DataSource } from './dataSource';

/** A lap's nominal boundary (from the `Lap` event, e.g. LapInfo.startTs/endTs)
 * is off by ~30-50m from where "Lap Dist" itself actually resets to 0 — this
 * finds the true reset points nearest those nominal boundaries and returns
 * the precise window, so anything computed from "Lap Dist" over this range
 * (distance-mode x-axis, total lap length, ...) reflects one real lap instead
 * of a slightly early/late window. Shared by TelemetryViewer.tsx (distance
 * x-axis mode) and AdminTrackCalibration.tsx (auto-scale suggestion). */
export async function findDistanceLapRange(
  ds: DataSource,
  nominalStart: number,
  nominalEnd: number,
): Promise<{ from: number; to: number }> {
  const PAD = 5;
  const s = await ds.fetchChannelSeries('Lap Dist', {
    from: Math.max(0, nominalStart - PAD),
    to: nominalEnd + PAD,
  });
  const values = s.values.value as (number | null)[];
  const resets: number[] = [];
  for (let i = 1; i < s.t.length; i++) {
    const v = values[i];
    const prev = values[i - 1];
    if (v != null && prev != null && v < prev - 100) resets.push(s.t[i]);
  }
  function nearest(target: number, exclude?: number): number {
    let best = target;
    let bestDiff = Infinity;
    for (const r of resets) {
      if (r === exclude) continue;
      const diff = Math.abs(r - target);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = r;
      }
    }
    return best;
  }
  if (resets.length === 0) return { from: nominalStart, to: nominalEnd };
  const trueStart = nearest(nominalStart);
  const trueEnd = nearest(nominalEnd, trueStart);
  // `to` is an inclusive bound server-side — nudge it just under the next lap's
  // reset sample so that first (~0m) sample doesn't tack a false "reset" onto
  // the tail of this lap's window.
  return { from: trueStart, to: trueEnd - 0.01 };
}
