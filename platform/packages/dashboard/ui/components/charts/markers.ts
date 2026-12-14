// Chart markers for deploys: which bucket of a series each deploy falls in.
import type { ChartMarker } from './ChartParts.tsx';

export type DeployMarkerInput = Readonly<{ id: string; deployedAt: string }>;

/**
 * One marker per deploy that went live inside a bucket of `times` (bucket starts, ISO).
 * A deploy before the first bucket or after the last one is left out.
 */
export function bucketMarkers(
  times: ReadonlyArray<string>,
  bucketSeconds: number,
  deploys: ReadonlyArray<DeployMarkerInput>,
  label: (deploy: DeployMarkerInput) => string,
): Array<ChartMarker> {
  const starts = times.map((time) => Date.parse(time));
  const size = bucketSeconds * 1000;
  const markers: Array<ChartMarker> = [];
  for (const deploy of deploys) {
    const at = Date.parse(deploy.deployedAt);
    if (!Number.isFinite(at) || !(size > 0)) {
      continue;
    }
    const index = starts.findIndex((start) => start <= at && at < start + size);
    if (index >= 0) {
      markers.push({ key: deploy.id, index, label: label(deploy) });
    }
  }
  return markers;
}
