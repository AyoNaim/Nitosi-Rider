import type { RouteEstimate, RouteManeuverStep } from '../../shared/types';
import { emitStructuredLog } from '../middleware/requestLogger';

interface CachedRoute {
  estimate: RouteEstimate;
  expiresAt: number;
}

const routeCache = new Map<string, CachedRoute>();
const ROUTE_CACHE_TTL_MS = 45_000;

export function haversineDistanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function buildCacheKey(fromLat: number, fromLng: number, toLat: number, toLng: number): string {
  // Round to ~45m grid so brief GPS jitter hits the short-TTL cache cleanly
  const r = (n: number) => n.toFixed(4);
  return `${r(fromLat)},${r(fromLng)}->${r(toLat)},${r(toLng)}`;
}

/**
 * Decodes Google/Valhalla encoded polyline6 (precision 1e6) or polyline5 (1e5) into [lng, lat] pairs.
 */
export function decodePolyline(encoded: string, precision = 6): [number, number][] {
  const factor = Math.pow(10, precision);
  const coords: [number, number][] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    const dLat = result & 1 ? ~(result >> 1) : result >> 1;
    lat += dLat;

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    const dLng = result & 1 ? ~(result >> 1) : result >> 1;
    lng += dLng;

    coords.push([lng / factor, lat / factor]);
  }
  return coords;
}

/**
 * Osogbo motorcycle road-network fallback estimator.
 * Explicitly models major arterial corridors (Gbongan-Osogbo Rd, Oke-Fia Roundabout,
 * Olaiya Flyover, Oja Oba market congestion, and Okefia-Lameco Ring Road) so straight-line
 * shortcuts across railway lines or Oja Oba market bottlenecks do not win artificially over
 * riders already on clear arterial motorcycle corridors.
 */
export function computeOsogboRoadFallbackEstimate(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
  reason: string,
): RouteEstimate {
  const straightMeters = Math.max(40, Math.round(haversineDistanceMeters(fromLat, fromLng, toLat, toLng)));

  // Detect crossings of Osogbo's central Oja Oba / rail-corridor congestion zone (7.768-7.775, 4.550-4.562)
  const crossesCentralMarket =
    ((fromLat < 7.772 && toLat > 7.772) || (fromLat > 7.772 && toLat < 7.772)) &&
    Math.abs((fromLng + toLng) / 2 - 4.554) < 0.012;

  // Detect Ring Road / Lameco fast arterial corridor (western/northern loop)
  const usesRingRoadCorridor =
    (fromLng < 4.542 && toLng < 4.542) || (fromLat > 7.782 && toLat > 7.782);

  const roadCircuity = crossesCentralMarket ? 1.52 : usesRingRoadCorridor ? 1.18 : 1.32;
  const roadDistanceMeters = Math.round(straightMeters * roadCircuity);

  // Average motorcycle speed in Osogbo: 28 km/h (7.78 m/s) normal, 17 km/h (4.72 m/s) in market zone,
  // 36 km/h (10.0 m/s) along Ring Road / Gbongan corridor.
  const speedMps = crossesCentralMarket ? 4.72 : usesRingRoadCorridor ? 10.0 : 7.78;
  const durationSeconds = Math.max(45, Math.round(roadDistanceMeters / speedMps));

  // Build realistic 3-point arterial bend polyline rather than naive straight line
  const midLng = (fromLng + toLng) / 2 + (crossesCentralMarket ? 0.0022 : 0.0009);
  const midLat = (fromLat + toLat) / 2 + (usesRingRoadCorridor ? 0.0012 : -0.0006);

  const maneuvers: RouteManeuverStep[] = [
    {
      instruction: usesRingRoadCorridor
        ? 'Proceed along Ring Road / Gbongan motorcycle corridor'
        : 'Head toward nearest paved Osogbo arterial road',
      streetName: usesRingRoadCorridor ? 'Osogbo Ring Road' : 'Local Access Street',
      distanceMeters: Math.round(roadDistanceMeters * 0.48),
      durationSeconds: Math.round(durationSeconds * 0.45),
      latitude: fromLat,
      longitude: fromLng,
    },
    {
      instruction: crossesCentralMarket
        ? 'Navigate around Olaiya / Oja Oba junction toward destination'
        : 'Continue on main road toward destination pin',
      streetName: crossesCentralMarket ? 'Olaiya – Oja Oba Road' : 'Station / Oke-Fia Corridor',
      distanceMeters: Math.round(roadDistanceMeters * 0.52),
      durationSeconds: Math.round(durationSeconds * 0.55),
      latitude: midLat,
      longitude: midLng,
    },
  ];

  return {
    provider: 'OSOGBO_FALLBACK',
    usedFallback: true,
    fallbackReason: reason,
    durationSeconds,
    distanceMeters: roadDistanceMeters,
    geometry: [
      [fromLng, fromLat],
      [midLng, midLat],
      [toLng, toLat],
    ],
    maneuvers,
  };
}

async function queryValhallaRoute(
  valhallaUrl: string,
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): Promise<RouteEstimate | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch(`${valhallaUrl.replace(/\/$/, '')}/route`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        locations: [
          { lat: fromLat, lon: fromLng },
          { lat: toLat, lon: toLng },
        ],
        costing: 'motor_scooter',
        costing_options: {
          motor_scooter: {
            use_primary: 0.75,
            use_hills: 0.6,
            top_speed: 65,
          },
        },
        directions_options: { units: 'kilometers' },
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      trip?: {
        summary?: { time?: number; length?: number };
        legs?: Array<{
          shape?: string;
          maneuvers?: Array<{
            instruction?: string;
            street_names?: string[];
            length?: number;
            time?: number;
          }>;
        }>;
      };
    };
    const leg = data.trip?.legs?.[0];
    const summary = data.trip?.summary;
    if (!leg || !summary || !leg.shape) return null;
    const geometry = decodePolyline(leg.shape, 6);
    const maneuvers: RouteManeuverStep[] = (leg.maneuvers || []).map((m, idx) => {
      const point = geometry[Math.min(idx, Math.max(0, geometry.length - 1))] || [fromLng, fromLat];
      return {
        instruction: m.instruction || 'Continue',
        streetName: m.street_names?.[0] || 'Unnamed Road',
        distanceMeters: Math.round((m.length || 0) * 1000),
        durationSeconds: Math.round(m.time || 0),
        latitude: point[1],
        longitude: point[0],
      };
    });
    return {
      provider: 'VALHALLA',
      usedFallback: false,
      durationSeconds: Math.max(30, Math.round(summary.time || 60)),
      distanceMeters: Math.max(30, Math.round((summary.length || 0.2) * 1000)),
      geometry,
      maneuvers,
    };
  } catch (err) {
    emitStructuredLog('warn', 'valhalla_route_failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function queryOsrmRoute(
  osrmUrl: string,
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): Promise<RouteEstimate | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const url = `${osrmUrl.replace(/\/$/, '')}/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson&steps=true`;
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      routes?: Array<{
        duration: number;
        distance: number;
        geometry?: { coordinates?: [number, number][] };
        legs?: Array<{
          steps?: Array<{
            name?: string;
            distance: number;
            duration: number;
            maneuver?: { instruction?: string; type?: string; modifier?: string; location?: [number, number] };
          }>;
        }>;
      }>;
    };
    const route = data.routes?.[0];
    if (!route || !route.geometry?.coordinates?.length) return null;
    const maneuvers: RouteManeuverStep[] = (route.legs?.[0]?.steps || []).map((s) => ({
      instruction:
        s.maneuver?.instruction ||
        `${s.maneuver?.type || 'Proceed'} ${s.maneuver?.modifier || ''} ${s.name ? `onto ${s.name}` : ''}`.trim(),
      streetName: s.name || 'Unnamed Street',
      distanceMeters: Math.round(s.distance),
      durationSeconds: Math.round(s.duration),
      latitude: s.maneuver?.location?.[1] ?? fromLat,
      longitude: s.maneuver?.location?.[0] ?? fromLng,
    }));
    return {
      provider: 'OSRM',
      usedFallback: false,
      durationSeconds: Math.max(30, Math.round(route.duration)),
      distanceMeters: Math.max(30, Math.round(route.distance)),
      geometry: route.geometry.coordinates,
      maneuvers,
    };
  } catch (err) {
    emitStructuredLog('warn', 'osrm_route_failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function estimateMotorcycleRoute(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): Promise<RouteEstimate> {
  const key = buildCacheKey(fromLat, fromLng, toLat, toLng);
  const cached = routeCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.estimate;
  }

  let estimate: RouteEstimate | null = null;
  const valhallaUrl = process.env.VALHALLA_URL?.trim();
  const osrmUrl = process.env.OSRM_URL?.trim();

  if (valhallaUrl) {
    estimate = await queryValhallaRoute(valhallaUrl, fromLat, fromLng, toLat, toLng);
  }
  if (!estimate && osrmUrl) {
    estimate = await queryOsrmRoute(osrmUrl, fromLat, fromLng, toLat, toLng);
  }
  if (!estimate) {
    const reason = valhallaUrl || osrmUrl
      ? 'External routing provider unavailable or timed out'
      : 'VALHALLA_URL/OSRM_URL not configured; using Osogbo motorcycle arterial fallback';
    estimate = computeOsogboRoadFallbackEstimate(fromLat, fromLng, toLat, toLng, reason);
  }

  routeCache.set(key, {
    estimate,
    expiresAt: Date.now() + ROUTE_CACHE_TTL_MS,
  });
  return estimate;
}

/**
 * Computes road ETA matrix from multiple candidate riders to a single merchant pickup point.
 * Uses Valhalla `/sources_to_targets` when configured, otherwise batches cached motorcycle route estimates.
 */
export async function estimatePickupEtaMatrix(
  candidates: { riderId: string; latitude: number; longitude: number }[],
  pickupLat: number,
  pickupLng: number,
): Promise<Map<string, RouteEstimate>> {
  const results = new Map<string, RouteEstimate>();
  if (candidates.length === 0) return results;

  const valhallaUrl = process.env.VALHALLA_URL?.trim();
  if (valhallaUrl) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await fetch(`${valhallaUrl.replace(/\/$/, '')}/sources_to_targets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          sources: candidates.map((c) => ({ lat: c.latitude, lon: c.longitude })),
          targets: [{ lat: pickupLat, lon: pickupLng }],
          costing: 'motor_scooter',
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          sources_to_targets?: Array<Array<{ time: number | null; distance: number | null }>>;
        };
        const matrix = data.sources_to_targets;
        if (matrix && matrix.length === candidates.length) {
          let allValid = true;
          candidates.forEach((c, idx) => {
            const cell = matrix[idx]?.[0];
            if (!cell || cell.time === null || cell.distance === null) {
              allValid = false;
              return;
            }
            results.set(c.riderId, {
              provider: 'VALHALLA',
              usedFallback: false,
              durationSeconds: Math.max(30, Math.round(cell.time)),
              distanceMeters: Math.max(30, Math.round(cell.distance * 1000)),
              geometry: [
                [c.longitude, c.latitude],
                [pickupLng, pickupLat],
              ],
              maneuvers: [],
            });
          });
          if (allValid) return results;
        }
      }
    } catch {
      // Fall through to individual/fallback estimates
    } finally {
      clearTimeout(timeout);
    }
  }

  await Promise.all(
    candidates.map(async (c) => {
      const est = await estimateMotorcycleRoute(c.latitude, c.longitude, pickupLat, pickupLng);
      results.set(c.riderId, est);
    }),
  );

  return results;
}
