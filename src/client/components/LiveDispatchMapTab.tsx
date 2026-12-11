import React, { useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { AlertTriangle, Check, Navigation, Send, ShieldAlert } from 'lucide-react';
import type { OpsDispatchOverview } from '../types';

maplibregl.setWorkerUrl(maplibreWorkerUrl);

interface LiveDispatchMapTabProps {
  overview: OpsDispatchOverview;
  busyAction: string | null;
  onSimulateOrder: (
    category: 'RESTAURANT' | 'PHARMACY',
    deliveryArea: string,
    targetPool: 'DEMO' | 'LIVE',
  ) => Promise<void>;
  onTriggerSosDrill: (incidentType: 'VEHICLE_BREAKDOWN' | 'ACCIDENT' | 'MEDICAL') => Promise<void>;
  onAcknowledgeSos: (incidentId: string) => Promise<void>;
  onResolveSos: (incidentId: string, resolutionNote: string) => Promise<void>;
}

const OSOGBO_BOUNDS = {
  minLng: 4.50,
  maxLng: 4.60,
  minLat: 7.73,
  maxLat: 7.82,
};

function projectToSvg(lat: number, lng: number) {
  const x = ((lng - OSOGBO_BOUNDS.minLng) / (OSOGBO_BOUNDS.maxLng - OSOGBO_BOUNDS.minLng)) * 800;
  const y = 440 - ((lat - OSOGBO_BOUNDS.minLat) / (OSOGBO_BOUNDS.maxLat - OSOGBO_BOUNDS.minLat)) * 440;
  return {
    x: Math.max(24, Math.min(776, x)),
    y: Math.max(24, Math.min(416, y)),
  };
}

export function LiveDispatchMapTab({
  overview,
  busyAction,
  onSimulateOrder,
  onTriggerSosDrill,
  onAcknowledgeSos,
  onResolveSos,
}: LiveDispatchMapTabProps) {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapInstanceRef = useRef<maplibregl.Map | null>(null);
  const markersRef = useRef<maplibregl.Marker[]>([]);
  const [mapReady, setMapReady] = useState(false);
  const [mapFallbackReason, setMapFallbackReason] = useState<string | null>(null);
  const [simCategory, setSimCategory] = useState<'RESTAURANT' | 'PHARMACY'>('RESTAURANT');
  const [simArea, setSimArea] = useState('Ring Road / Lameco');
  const [simTargetPool, setSimTargetPool] = useState<'DEMO' | 'LIVE'>('DEMO');
  const [resolveNotes, setResolveNotes] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!mapContainerRef.current || mapInstanceRef.current) return;
    try {
      const map = new maplibregl.Map({
        container: mapContainerRef.current,
        style: 'https://tiles.openfreemap.org/styles/liberty',
        center: [4.554, 7.774],
        zoom: 12.7,
        attributionControl: false,
      });

      map.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'top-right');
      map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');

      map.on('load', () => {
        setMapReady(true);
      });
      map.on('error', () => {
        setMapFallbackReason('Vector tile host unreachable in sandbox — showing live Osogbo coordinate telemetry canvas.');
      });

      mapInstanceRef.current = map;
      return () => {
        markersRef.current.forEach((m) => m.remove());
        markersRef.current = [];
        map.remove();
        mapInstanceRef.current = null;
      };
    } catch {
      setMapFallbackReason('WebGL context unavailable — showing live Osogbo coordinate telemetry canvas.');
    }
  }, []);

  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map) return;

    markersRef.current.forEach((m) => m.remove());
    markersRef.current = [];

    // Verified Osogbo Businesses
    overview.businesses.forEach((biz) => {
      const el = document.createElement('div');
      el.className = 'w-3 h-3 rounded-sm border border-white bg-[#22221F] shadow-sm';
      el.title = `${biz.name} (${biz.type})`;
      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([biz.longitude, biz.latitude])
        .setPopup(
          new maplibregl.Popup({ offset: 12 }).setText(`${biz.name} · ${biz.area} (${biz.type})`),
        )
        .addTo(map);
      markersRef.current.push(marker);
    });

    // Live Riders
    overview.riders.forEach((rider) => {
      if (!rider.latestLocation) return;
      const el = document.createElement('div');
      const color =
        rider.availabilityStatus === 'ON_DELIVERY'
          ? '#B86B49'
          : rider.availabilityStatus === 'ONLINE'
            ? '#3F6232'
            : '#6E6C65';
      el.style.width = '14px';
      el.style.height = '14px';
      el.style.borderRadius = '9999px';
      el.style.border = '2px solid #FFFFFF';
      el.style.backgroundColor = color;
      el.title = `${rider.fullName} (${rider.availabilityStatus})`;

      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([rider.latestLocation.longitude, rider.latestLocation.latitude])
        .setPopup(
          new maplibregl.Popup({ offset: 12 }).setText(
            `${rider.fullName} · ${rider.availabilityStatus} · ${rider.plateNumber}`,
          ),
        )
        .addTo(map);
      markersRef.current.push(marker);
    });

    // Active Emergency Beacons
    overview.emergencies
      .filter((e) => e.status !== 'RESOLVED')
      .forEach((sos) => {
        const el = document.createElement('div');
        el.style.width = '18px';
        el.style.height = '18px';
        el.style.borderRadius = '9999px';
        el.style.border = '2px solid #FFFFFF';
        el.style.backgroundColor = '#B8332A';
        const marker = new maplibregl.Marker({ element: el })
          .setLngLat([sos.longitude, sos.latitude])
          .setPopup(new maplibregl.Popup({ offset: 12 }).setText(`SOS: ${sos.riderName} (${sos.incidentType})`))
          .addTo(map);
        markersRef.current.push(marker);
      });

    if (mapReady && map.isStyleLoaded()) {
      const routeFeatures = overview.riders
        .filter((r) => r.activeDelivery && r.latestLocation)
        .map((r) => ({
          type: 'Feature' as const,
          properties: {},
          geometry: {
            type: 'LineString' as const,
            coordinates: [
              [r.latestLocation!.longitude, r.latestLocation!.latitude],
              [r.activeDelivery!.pickupLng, r.activeDelivery!.pickupLat],
              [r.activeDelivery!.dropoffLng, r.activeDelivery!.dropoffLat],
            ],
          },
        }));

      const src = map.getSource('ops-active-routes') as maplibregl.GeoJSONSource | undefined;
      const collection = { type: 'FeatureCollection' as const, features: routeFeatures };
      if (src) {
        src.setData(collection);
      } else {
        map.addSource('ops-active-routes', { type: 'geojson', data: collection });
        map.addLayer({
          id: 'ops-active-routes-layer',
          type: 'line',
          source: 'ops-active-routes',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': '#B86B49', 'line-width': 3 },
        });
      }
    }
  }, [overview, mapReady]);

  const activeEmergencies = overview.emergencies.filter((e) => e.status !== 'RESOLVED');
  const onlineRiders = overview.riders.filter(
    (r) => r.verificationStatus === 'APPROVED' && r.availabilityStatus !== 'OFFLINE',
  );
  const eligibleRiders = overview.riders.filter((r) =>
    r.dispatchEligibility
      ? r.dispatchEligibility.eligible
      : r.verificationStatus === 'APPROVED' &&
        r.availabilityStatus === 'ONLINE' &&
        r.locationPermissionGranted &&
        Boolean(r.latestLocation) &&
        !r.latestLocation?.isStale,
  );
  const activeCycles = overview.cycles.filter((c) =>
    ['SEARCHING', 'ESCALATED_TO_OPS', 'EMERGENCY_RESCUE'].includes(c.status),
  );

  return (
    <div className="space-y-6">
      {/* Operations Simulation Toolbar (Rendered strictly when ENABLE_DEMO_DATA=true) */}
      {overview.demoDataEnabled ? (
        <div className="flex flex-wrap items-center justify-between gap-4 bg-[#F5F2EA] border border-[#B86B49]/40 rounded-lg p-4">
          <div className="flex flex-wrap items-center gap-3">
            <span className="px-2 py-1 text-[11px] font-mono font-semibold bg-[#B86B49]/15 text-[#8F4C30] rounded">
              DEMO MODE ACTIVE
            </span>
            <select
              aria-label="Simulate order category"
              value={simCategory}
              onChange={(e) => setSimCategory(e.target.value as 'RESTAURANT' | 'PHARMACY')}
              className="px-3 py-2 text-xs font-medium bg-white border border-[#22221F]/20 rounded-md"
            >
              <option value="RESTAURANT">Simulated Restaurant Order</option>
              <option value="PHARMACY">Simulated Pharmacy Order</option>
            </select>

            <select
              aria-label="Delivery dropoff area"
              value={simArea}
              onChange={(e) => setSimArea(e.target.value)}
              className="px-3 py-2 text-xs font-medium bg-white border border-[#22221F]/20 rounded-md"
            >
              <option value="Ring Road / Lameco">Drop-off: Ring Road / Lameco</option>
              <option value="Dada Estate">Drop-off: Dada Estate</option>
              <option value="Oke-Fia">Drop-off: Oke-Fia</option>
              <option value="Alekuwodo">Drop-off: Alekuwodo</option>
            </select>

            <select
              aria-label="Target rider pool"
              value={simTargetPool}
              onChange={(e) => setSimTargetPool(e.target.value as 'DEMO' | 'LIVE')}
              className="px-3 py-2 text-xs font-medium bg-white border border-[#22221F]/20 rounded-md"
            >
              <option value="DEMO">Target Pool: Demo Fleet (is_demo=true)</option>
              <option value="LIVE">Target Pool: Live APK Riders (is_demo=false)</option>
            </select>

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => onSimulateOrder(simCategory, simArea, simTargetPool)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold bg-[#22221F] text-[#EDE9DF] rounded-md hover:bg-[#3A3A35] transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <Send className="w-3.5 h-3.5" />
              {busyAction === 'simulate-order' ? 'Dispatching...' : 'Simulate Demo Order'}
            </button>
          </div>

          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => onTriggerSosDrill('VEHICLE_BREAKDOWN')}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold bg-[#B8332A] text-white rounded-md hover:bg-[#96261E] transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <ShieldAlert className="w-3.5 h-3.5" />
            {busyAction === 'sos-drill' ? 'Triggering Rescue...' : 'Trigger Demo SOS Drill'}
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg px-4 py-2.5 text-xs text-[#45443F]">
          <span>
            <strong className="text-[#22221F]">Live Production Mode</strong> · Showing database-backed riders, orders, and incidents only.
          </span>
          <span className="font-mono text-[#3F6232] font-semibold">ENABLE_DEMO_DATA=false</span>
        </div>
      )}

      {overview.dispatchConfig?.testingModeActive && (
        <div className="flex flex-wrap items-center justify-between gap-2 bg-[#FBF3E2] border border-[#B86B49]/40 rounded-lg px-4 py-2.5 text-xs text-[#6B3B24]">
          <span>
            <strong className="text-[#22221F]">Out-of-Town Dispatch Testing Mode Active</strong> · Riders outside the default{' '}
            {overview.dispatchConfig.defaultRadiusKm} km Osogbo geofence are eligible up to{' '}
            {overview.dispatchConfig.maxRadiusKm.toLocaleString()} km
            {overview.dispatchConfig.outOfTownTestingEnabled ? ' (testing bypass enabled).' : '.'}
          </span>
          <span className="font-mono font-semibold">
            MAX RADIUS {overview.dispatchConfig.maxRadiusKm.toLocaleString()} KM
          </span>
        </div>
      )}

      {overview.realtimeDiagnostics &&
        (!overview.realtimeDiagnostics.supabaseClientTokenConfigured ||
          !overview.realtimeDiagnostics.supabaseBroadcastConfigured) && (
          <div className="flex flex-wrap items-center justify-between gap-2 bg-[#F5F2EA] border border-[#B86B49]/35 rounded-lg px-4 py-2.5 text-xs text-[#45443F]">
            <span>
              <strong className="text-[#22221F]">Realtime Push Fallback (Polling Mode 6s)</strong> · Mobile rider push
              channels fall back to polling because{' '}
              <span className="font-mono">
                {Array.from(
                  new Set([
                    ...overview.realtimeDiagnostics.missingClientTokenVars,
                    ...overview.realtimeDiagnostics.missingBroadcastVars,
                  ]),
                ).join(', ')}
              </span>{' '}
              not set on this server.
            </span>
            <span className="font-mono text-[#8F4C30] font-semibold">POLLING FALLBACK</span>
          </div>
        )}

      {overview.realtimeDiagnostics &&
        overview.realtimeDiagnostics.supabaseClientTokenConfigured &&
        overview.realtimeDiagnostics.supabaseBroadcastConfigured &&
        (overview.realtimeDiagnostics.rlsStatus === 'POLICY_MISSING' ||
          overview.realtimeDiagnostics.rlsStatus === 'RLS_DISABLED') && (
          <div className="bg-[#FBE8E6] border border-[#B8332A]/40 rounded-lg px-4 py-3 text-xs text-[#45443F] space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-[#B8332A]">
                Supabase Realtime Channel RLS Policy Missing ({overview.realtimeDiagnostics.rlsStatus})
              </strong>
              <span className="font-mono text-[#B8332A] font-semibold">WS JOIN BLOCKED · 6S POLLING</span>
            </div>
            <p>
              Private rider WebSockets are being rejected (<code className="font-mono">Unauthorized</code>) because{' '}
              <code className="font-mono">realtime.messages</code> lacks an authenticated{' '}
              <code className="font-mono">SELECT</code> policy. Open Rider DevTools to copy the Supabase SQL remediation.
            </p>
          </div>
        )}

      {/* Active Emergency SOS Command Surface */}
      {activeEmergencies.length > 0 && (
        <section className="space-y-3" aria-label="Active emergency incidents">
          {activeEmergencies.map((sos) => (
            <div
              key={sos.id}
              className="bg-[#FBE8E6] border border-[#B8332A]/45 rounded-lg p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-[#B8332A]">
                  <AlertTriangle className="w-4 h-4" />
                  {sos.isDemo && (
                    <span className="px-1.5 py-0.5 text-[10px] font-mono bg-[#B8332A] text-white rounded">
                      DEMO
                    </span>
                  )}
                  <span>Emergency {sos.incidentType.replace(/_/g, ' ')}</span>
                  <span aria-hidden="true">·</span>
                  <span>{sos.status}</span>
                  {sos.orderNumber && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{sos.orderNumber}</span>
                    </>
                  )}
                </div>
                <h2 className="text-base font-bold text-[#22221F]">
                  {sos.riderName} ({sos.riderPhone})
                </h2>
                <p className="text-sm text-[#45443F]">{sos.description}</p>
                <p className="text-xs font-mono tabular-nums text-[#45443F]">
                  GPS {sos.latitude.toFixed(5)}, {sos.longitude.toFixed(5)}
                  {sos.rescueDispatchTriggered ? ' · Rescue wave dispatched to backup riders' : ''}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                {(sos.status === 'OPEN' || sos.status === 'RESCUE_DISPATCHED') && (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => onAcknowledgeSos(sos.id)}
                    className="px-4 py-2 text-xs font-semibold bg-[#22221F] text-[#EDE9DF] rounded-md hover:bg-[#3A3A35] whitespace-nowrap"
                  >
                    Acknowledge SOS
                  </button>
                )}
                <input
                  type="text"
                  value={resolveNotes[sos.id] ?? ''}
                  onChange={(e) =>
                    setResolveNotes((prev) => ({ ...prev, [sos.id]: e.target.value }))
                  }
                  placeholder="Resolution note (e.g. parcel transferred)"
                  className="px-3 py-2 text-xs bg-white border border-[#22221F]/20 rounded-md w-56"
                />
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    onResolveSos(
                      sos.id,
                      resolveNotes[sos.id]?.trim() ||
                        'Backup courier confirmed parcel handover and rider safety.',
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-[#3F6232] text-white rounded-md hover:bg-[#2F4B25] whitespace-nowrap"
                >
                  <Check className="w-3.5 h-3.5" />
                  Resolve Incident
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Primary KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-4">
          <p className="text-xs text-[#45443F]">Dispatch-Eligible Riders</p>
          <p className="text-2xl font-bold font-mono tabular-nums text-[#22221F] mt-1">
            {eligibleRiders.length}
          </p>
          <p className="text-[11px] font-mono text-[#6E6C65] mt-0.5">
            {onlineRiders.length} online · {overview.dispatchConfig?.maxRadiusKm ?? 10} km radius
          </p>
          {onlineRiders.length > eligibleRiders.length && (
            <p className="text-[11px] font-medium text-[#B8332A] mt-1">
              {onlineRiders.length - eligibleRiders.length} online rider(s) ineligible — check telemetry
            </p>
          )}
        </div>
        <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-4">
          <p className="text-xs text-[#45443F]">Active Dispatch Cycles</p>
          <p className="text-2xl font-bold font-mono tabular-nums text-[#22221F] mt-1">
            {activeCycles.length}
          </p>
        </div>
        <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-4">
          <p className="text-xs text-[#45443F]">Open SOS Incidents</p>
          <p className="text-2xl font-bold font-mono tabular-nums text-[#B8332A] mt-1">
            {activeEmergencies.length}
          </p>
        </div>
        <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-4">
          <p className="text-xs text-[#45443F]">Routing & Spatial Index</p>
          <p className="text-sm font-semibold font-mono text-[#22221F] mt-2">
            {overview.routingProvider} · {overview.postGisEnabled ? 'PostGIS GiST' : 'Lat/Lng Index'}
          </p>
        </div>
      </div>

      {/* Main Split: Live MapLibre Viewport + Active Riders / Cycles */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-7 bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg overflow-hidden flex flex-col">
          <div className="px-4 py-3 border-b border-[#22221F]/10 flex items-center justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold text-[#22221F]">
                Live Osogbo Rider & Dispatch Map
              </h2>
              <p className="text-xs text-[#45443F]">
                Verified pharmacies & kitchens · Online riders · Active routes · SOS beacons
              </p>
            </div>
            <span className="text-xs font-mono text-[#45443F] whitespace-nowrap">
              7.7725°N, 4.5520°E
            </span>
          </div>

          <div className="relative h-[440px] w-full bg-[#E5E0D5]">
            <div ref={mapContainerRef} className="absolute inset-0" />
            {mapFallbackReason && (
              <svg
                viewBox="0 0 800 440"
                className="absolute inset-0 w-full h-full bg-[#E6E1D5]"
                role="img"
                aria-label="Osogbo live coordinate dispatch plot"
              >
                <defs>
                  <pattern id="osogboGrid" width="40" height="40" patternUnits="userSpaceOnUse">
                    <path d="M 40 0 L 0 0 0 40" fill="none" stroke="#22221F" strokeOpacity="0.06" />
                  </pattern>
                </defs>
                <rect width="800" height="440" fill="url(#osogboGrid)" />
                {overview.businesses.map((b) => {
                  const pt = projectToSvg(b.latitude, b.longitude);
                  return (
                    <g key={b.id} transform={`translate(${pt.x}, ${pt.y})`}>
                      <rect x="-5" y="-5" width="10" height="10" rx="2" fill="#22221F" />
                      <text x="9" y="4" fontSize="10" fill="#45443F" fontFamily="Plus Jakarta Sans">
                        {b.name}
                      </text>
                    </g>
                  );
                })}
                {overview.riders
                  .filter((r) => r.latestLocation)
                  .map((r) => {
                    const pt = projectToSvg(r.latestLocation!.latitude, r.latestLocation!.longitude);
                    const fill =
                      r.availabilityStatus === 'ON_DELIVERY'
                        ? '#B86B49'
                        : r.availabilityStatus === 'ONLINE'
                          ? '#3F6232'
                          : '#6E6C65';
                    return (
                      <g key={r.id} transform={`translate(${pt.x}, ${pt.y})`}>
                        <circle r="7" fill={fill} stroke="#FFFFFF" strokeWidth="2" />
                        <text x="10" y="3" fontSize="10" fontWeight="600" fill="#22221F">
                          {r.fullName.split(' ')[0]}
                        </text>
                      </g>
                    );
                  })}
                {activeEmergencies.map((sos) => {
                  const pt = projectToSvg(sos.latitude, sos.longitude);
                  return (
                    <g key={sos.id} transform={`translate(${pt.x}, ${pt.y})`}>
                      <circle r="16" fill="#B8332A" fillOpacity="0.18" />
                      <circle r="8" fill="#B8332A" stroke="#FFFFFF" strokeWidth="2" />
                      <text x="12" y="4" fontSize="11" fontWeight="700" fill="#B8332A">
                        SOS · {sos.riderName.split(' ')[0]}
                      </text>
                    </g>
                  );
                })}
              </svg>
            )}
          </div>

          <div className="px-4 py-2.5 border-t border-[#22221F]/10 flex flex-wrap items-center justify-between gap-2 text-xs text-[#45443F]">
            <span>
              Map data © OpenStreetMap contributors · Style OpenFreeMap Liberty
            </span>
            {mapFallbackReason && <span className="text-[#8F4C30]">{mapFallbackReason}</span>}
          </div>
        </div>

        {/* Live Fleet Roster */}
        <div className="lg:col-span-5 bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-4 flex flex-col">
          <h2 className="text-sm font-semibold text-[#22221F] mb-3">
            Live Rider Telemetry ({overview.riders.length})
          </h2>
          {overview.riders.length === 0 ? (
            <div className="py-12 text-center text-xs text-[#45443F] space-y-1">
              <p className="font-semibold text-[#22221F]">No registered riders in this environment.</p>
              <p>Live rider telemetry will appear here once riders register and stream GPS updates.</p>
            </div>
          ) : (
            <div className="divide-y divide-[#22221F]/10 overflow-y-auto max-h-[440px]">
              {overview.riders.map((rider) => {
                const eligibility = rider.dispatchEligibility;
                return (
                  <div key={rider.id} className="py-3 first:pt-0 last:pb-0 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-[#22221F]">
                        {rider.fullName}
                        {rider.isDemo && (
                          <span className="ml-2 px-1.5 py-0.5 text-[10px] font-mono bg-[#B86B49]/20 text-[#8F4C30] rounded">
                            DEMO
                          </span>
                        )}
                      </span>
                      <span
                        className={`text-xs font-mono font-semibold ${
                          eligibility
                            ? eligibility.eligible
                              ? 'text-[#3F6232]'
                              : 'text-[#8F4C30]'
                            : 'text-[#45443F]'
                        }`}
                      >
                        {eligibility ? eligibility.statusLabel : `${rider.availabilityStatus} · ${rider.verificationStatus}`}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[#45443F]">
                      <span>{rider.operatingArea}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">{rider.plateNumber}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {rider.completedDeliveriesCount} trips
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">
                        {rider.availabilityStatus}/{rider.verificationStatus}
                      </span>
                    </div>
                    {eligibility && !eligibility.eligible && eligibility.primaryReason && (
                      <p className="text-xs text-[#8F4C30] font-medium">
                        Ineligible: {eligibility.primaryReason}
                      </p>
                    )}
                    {rider.latestLocation ? (
                      <p className="text-xs font-mono tabular-nums text-[#6E6C65]">
                        {rider.latestLocation.latitude.toFixed(4)}, {rider.latestLocation.longitude.toFixed(4)}
                        {' · '}±{Math.round(rider.latestLocation.accuracyMeters)}m
                        {rider.latestLocation.isStale ? ' · STALE' : ' · LIVE'}
                        {eligibility?.outsideDefaultOsogboRadius && eligibility.distanceFromOsogboMeters !== null
                          ? ` · ${(eligibility.distanceFromOsogboMeters / 1000).toFixed(1)} km from Osogbo`
                          : ''}
                      </p>
                    ) : (
                      <p className="text-xs text-[#6E6C65]">No GPS ping yet</p>
                    )}
                    {rider.activeDelivery && (
                      <p className="text-xs text-[#B86B49] font-medium flex items-center gap-1.5">
                        <Navigation className="w-3 h-3" />
                        {rider.activeDelivery.orderNumber} → {rider.activeDelivery.deliveryArea} (
                        {rider.activeDelivery.deliveryStatus})
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
