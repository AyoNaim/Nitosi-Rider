import type { RouteEstimate } from '../types';

const DEVIATION_THRESHOLD_METERS = 45;
const MIN_RECALCULATION_INTERVAL_MS = 18_000;

let lastRecalculationMs = 0;

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function minimumDistanceToRouteMeters(
  riderLat: number,
  riderLng: number,
  geometry: [number, number][],
): number {
  if (geometry.length === 0) return Infinity;
  let minMeters = Infinity;
  for (const [lng, lat] of geometry) {
    const dist = haversineMeters(riderLat, riderLng, lat, lng);
    if (dist < minMeters) minMeters = dist;
  }
  return minMeters;
}

export function shouldRecalculateRoute(
  riderLat: number,
  riderLng: number,
  currentRoute: RouteEstimate | null,
): boolean {
  const now = Date.now();
  if (now - lastRecalculationMs < MIN_RECALCULATION_INTERVAL_MS) {
    return false;
  }
  if (!currentRoute || currentRoute.geometry.length < 2) {
    lastRecalculationMs = now;
    return true;
  }
  const offsetMeters = minimumDistanceToRouteMeters(riderLat, riderLng, currentRoute.geometry);
  if (offsetMeters > DEVIATION_THRESHOLD_METERS) {
    lastRecalculationMs = now;
    return true;
  }
  return false;
}

export function routeToGeoJsonLine(geometry: [number, number][]) {
  return {
    type: 'FeatureCollection' as const,
    features:
      geometry.length >= 2
        ? [
            {
              type: 'Feature' as const,
              properties: {},
              geometry: {
                type: 'LineString' as const,
                coordinates: geometry,
              },
            },
          ]
        : [],
  };
}
