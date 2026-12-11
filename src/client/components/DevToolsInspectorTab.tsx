import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { extractApiErrorMessage } from '../lib/apiError';
import type {
  OpsDispatchCycle,
  OpsOrderRow,
  OpsRider,
  RiderDispatchInspectorSnapshot,
  TelemetryLevel,
  TelemetryLogRecord,
  TelemetrySource,
} from '../types';

interface DevToolsInspectorTabProps {
  riders: OpsRider[];
  cycles: OpsDispatchCycle[];
  orders: OpsOrderRow[];
  busyAction: string | null;
  onTriggerOrderDispatch: (orderId: string) => Promise<void>;
  onManualDispatchToRider: (orderId: string, riderId: string, riderName?: string) => Promise<void>;
}

export function DevToolsInspectorTab({
  riders,
  cycles,
  orders,
  busyAction,
  onTriggerOrderDispatch,
  onManualDispatchToRider,
}: DevToolsInspectorTabProps) {
  const defaultRiderId = useMemo(() => {
    const online = riders.find((r) => r.availabilityStatus === 'ONLINE' && !r.isDemo);
    const approved = riders.find((r) => r.verificationStatus === 'APPROVED' && !r.isDemo);
    return online?.id ?? approved?.id ?? riders[0]?.id ?? '';
  }, [riders]);

  const [selectedRiderId, setSelectedRiderId] = useState<string>(defaultRiderId);
  const [snapshot, setSnapshot] = useState<RiderDispatchInspectorSnapshot | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [showPayloadJson, setShowPayloadJson] = useState(false);

  const [logs, setLogs] = useState<TelemetryLogRecord[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [sourceFilter, setSourceFilter] = useState<'ALL' | TelemetrySource>('ALL');
  const [levelFilter, setLevelFilter] = useState<'all' | TelemetryLevel>('all');
  const [riderLogFilter, setRiderLogFilter] = useState<string>('ALL');
  const [searchText, setSearchText] = useState('');
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null);
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedRiderId && defaultRiderId) {
      setSelectedRiderId(defaultRiderId);
    }
  }, [selectedRiderId, defaultRiderId]);

  const inspectRider = useCallback(async (riderId: string) => {
    if (!riderId) {
      setSnapshot(null);
      return;
    }
    setInspectLoading(true);
    setInspectError(null);
    try {
      const res = await fetch(`/api/admin/dispatch/riders/${encodeURIComponent(riderId)}/inspect`, {
        credentials: 'include',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(data, `Inspection failed (HTTP ${res.status}).`));
      }
      setSnapshot(data as RiderDispatchInspectorSnapshot);
    } catch (err) {
      setInspectError(err instanceof Error ? err.message : 'Unable to inspect rider dispatch flow.');
    } finally {
      setInspectLoading(false);
    }
  }, []);

  const fetchLogs = useCallback(async () => {
    setLogsLoading(true);
    setLogsError(null);
    try {
      const params = new URLSearchParams();
      if (sourceFilter !== 'ALL') params.set('source', sourceFilter);
      if (levelFilter !== 'all') params.set('level', levelFilter);
      if (riderLogFilter !== 'ALL') params.set('riderId', riderLogFilter);
      if (searchText.trim()) params.set('search', searchText.trim());
      params.set('limit', '150');

      const res = await fetch(`/api/admin/dispatch/logs?${params.toString()}`, {
        credentials: 'include',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(data, `Could not load diagnostic logs (HTTP ${res.status}).`));
      }
      setLogs(Array.isArray(data.logs) ? (data.logs as TelemetryLogRecord[]) : []);
    } catch (err) {
      setLogsError(err instanceof Error ? err.message : 'Unable to load diagnostic logs.');
    } finally {
      setLogsLoading(false);
    }
  }, [sourceFilter, levelFilter, riderLogFilter, searchText]);

  useEffect(() => {
    if (selectedRiderId) {
      inspectRider(selectedRiderId).catch(() => {});
    }
  }, [selectedRiderId, inspectRider]);

  useEffect(() => {
    fetchLogs().catch(() => {});
    if (!autoRefresh) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      fetchLogs().catch(() => {});
    }, 5_000);
    return () => clearInterval(timer);
  }, [fetchLogs, autoRefresh]);

  const handleClearLogs = async () => {
    setLogsError(null);
    try {
      const res = await fetch('/api/admin/dispatch/logs', {
        method: 'DELETE',
        headers: { 'X-Requested-With': 'fetch' },
        credentials: 'include',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(data, 'Could not clear logs.'));
      }
      setLogs([]);
    } catch (err) {
      setLogsError(err instanceof Error ? err.message : 'Could not clear logs.');
    }
  };

  const handleCopyJson = async () => {
    const bundle = {
      exportedAt: new Date().toISOString(),
      inspectorSnapshot: snapshot,
      recentLogs: logs.slice(0, 60),
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(bundle, null, 2));
      setCopiedNotice('Copied diagnostic snapshot + logs JSON');
      setTimeout(() => setCopiedNotice(null), 3000);
    } catch {
      setCopiedNotice('Clipboard blocked — inspect JSON panel below');
      setShowPayloadJson(true);
    }
  };

  const waitingCycles = useMemo(
    () => cycles.filter((c) => c.status === 'ESCALATED_TO_OPS' || c.status === 'SEARCHING'),
    [cycles],
  );

  const readyUnassignedOrders = useMemo(
    () =>
      orders.filter(
        (o) =>
          (o.status === 'READY' || o.status === 'READY_FOR_DISPATCH') &&
          o.paymentStatus === 'PAID' &&
          !o.riderId,
      ),
    [orders],
  );

  return (
    <div className="space-y-6">
      {/* Section 1: 7-Step End-to-End Rider Flow Debugger */}
      <section className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-[#B86B49]">
              Zero-Install Browser DevTools · Logic Flow Inspector
            </p>
            <h2 className="text-lg font-semibold text-[#22221F]">
              End-to-End Rider Dispatch Flow Debugger
            </h2>
            <p className="text-xs text-[#45443F] mt-0.5">
              Pinpoints the exact step where order matching or delivery to a rider&apos;s phone breaks down.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={selectedRiderId}
              onChange={(e) => setSelectedRiderId(e.target.value)}
              className="bg-white border border-[#22221F]/20 rounded-md px-3 py-2 text-xs font-medium text-[#22221F]"
              aria-label="Select rider to inspect"
            >
              {riders.length === 0 ? (
                <option value="">No riders found</option>
              ) : (
                riders.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.fullName} · {r.availabilityStatus} ({r.verificationStatus})
                  </option>
                ))
              )}
            </select>

            <button
              type="button"
              onClick={() => selectedRiderId && inspectRider(selectedRiderId)}
              disabled={!selectedRiderId || inspectLoading}
              className="px-3.5 py-2 text-xs font-semibold bg-[#22221F] text-[#EDE9DF] rounded-md hover:bg-[#3A3A35] disabled:opacity-50"
            >
              {inspectLoading ? 'Inspecting…' : 'Inspect Live Flow'}
            </button>

            <button
              type="button"
              onClick={handleCopyJson}
              className="px-3 py-2 text-xs font-semibold bg-white border border-[#22221F]/20 text-[#22221F] rounded-md hover:bg-[#EDE9DF]"
            >
              Copy Diagnostics JSON
            </button>
          </div>
        </div>

        {copiedNotice && (
          <div className="text-xs font-semibold text-[#3F6232] bg-[#EEF3E8] border border-[#3F6232]/25 rounded px-3 py-2">
            {copiedNotice}
          </div>
        )}

        {inspectError && (
          <div className="text-xs font-semibold text-[#B8332A] bg-[#FBE8E6] border border-[#B8332A]/30 rounded px-3 py-2">
            {inspectError}
          </div>
        )}

        {snapshot ? (
          <div className="space-y-4">
            {/* Key telemetry cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="bg-white border border-[#22221F]/10 rounded-md p-3">
                <p className="text-[10px] font-bold uppercase text-[#6E6C64]">Rider State</p>
                <p className="text-sm font-semibold text-[#22221F] mt-1">
                  {snapshot.availabilityStatus} · {snapshot.operationalState}
                </p>
                <p className="text-xs text-[#45443F] mt-0.5">{snapshot.verificationStatus}</p>
              </div>
              <div className="bg-white border border-[#22221F]/10 rounded-md p-3">
                <p className="text-[10px] font-bold uppercase text-[#6E6C64]">Server GPS Freshness</p>
                <p
                  className={`text-sm font-mono font-semibold mt-1 ${
                    snapshot.gpsFreshnessSeconds !== null && snapshot.gpsFreshnessSeconds <= 300
                      ? 'text-[#3F6232]'
                      : 'text-[#B8332A]'
                  }`}
                >
                  {snapshot.gpsFreshnessSeconds !== null ? `${snapshot.gpsFreshnessSeconds}s ago` : 'NO GPS YET'}
                </p>
                <p className="text-xs text-[#45443F] mt-0.5 font-mono">
                  {snapshot.latestLocation
                    ? `${snapshot.latestLocation.latitude.toFixed(4)}, ${snapshot.latestLocation.longitude.toFixed(4)} (±${Math.round(snapshot.latestLocation.accuracyMeters)}m)`
                    : 'No coordinate stored'}
                </p>
              </div>
              <div className="bg-white border border-[#22221F]/10 rounded-md p-3">
                <p className="text-[10px] font-bold uppercase text-[#6E6C64]">Pending Offers (/me &amp; /jobs)</p>
                <p className="text-sm font-mono font-semibold text-[#22221F] mt-1">
                  {snapshot.pendingOffersCount} offer(s) ready
                </p>
                <p className="text-xs text-[#45443F] mt-0.5">
                  {snapshot.activeDelivery
                    ? `Active: ${snapshot.activeDelivery.orderNumber}`
                    : 'No active delivery lock'}
                </p>
              </div>
              <div className="bg-white border border-[#22221F]/10 rounded-md p-3">
                <p className="text-[10px] font-bold uppercase text-[#6E6C64]">Waiting Orders &amp; Realtime</p>
                <p className="text-sm font-semibold text-[#22221F] mt-1">
                  {snapshot.waitingEscalatedOrdersCount} waiting order(s)
                </p>
                <p className="text-xs text-[#45443F] mt-0.5">
                  {!snapshot.realtimeDiagnostics.supabaseBroadcastConfigured ||
                  !snapshot.realtimeDiagnostics.supabaseClientTokenConfigured
                    ? 'HTTP 6s Polling Fallback'
                    : snapshot.realtimeDiagnostics.rlsStatus === 'POLICY_MISSING' ||
                        snapshot.realtimeDiagnostics.rlsStatus === 'RLS_DISABLED'
                      ? 'Supabase RLS Policy Missing (6s Poll)'
                      : 'Supabase Realtime Active'}
                </p>
              </div>
            </div>

            {snapshot.realtimeDiagnostics.remediationSql && (
              <div className="bg-[#FBE8E6] border border-[#B8332A]/35 rounded-md p-3.5 space-y-2">
                <p className="text-xs font-semibold text-[#B8332A]">
                  Supabase Realtime Channel Authorization Blocked ({snapshot.realtimeDiagnostics.rlsStatus})
                </p>
                <p className="text-xs text-[#45443F]">
                  Riders will fail channel join with <code className="font-mono">Unauthorized</code> until this SQL is
                  executed in your Supabase Dashboard SQL Editor:
                </p>
                <pre className="bg-[#1B1B19] text-[#EDE9DF] text-[11px] font-mono p-3 rounded overflow-x-auto">
                  {snapshot.realtimeDiagnostics.remediationSql}
                </pre>
              </div>
            )}

            {/* 7-Step Flow Breakdown */}
            <div className="bg-white border border-[#22221F]/10 rounded-md divide-y divide-[#22221F]/10">
              {snapshot.flowSteps.map((step) => (
                <div key={step.key} className="px-4 py-3 flex flex-wrap items-start gap-3">
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 mt-0.5 ${
                      step.status === 'PASS'
                        ? 'bg-[#EEF3E8] text-[#3F6232]'
                        : step.status === 'WARN'
                          ? 'bg-[#FDF4E2] text-[#8A5A14]'
                          : 'bg-[#FBE8E6] text-[#B8332A]'
                    }`}
                  >
                    {step.status}
                  </span>
                  <div className="flex-1 min-w-[220px]">
                    <p className="text-xs font-semibold text-[#22221F]">{step.label}</p>
                    <p className="text-xs text-[#45443F] mt-0.5">{step.detail}</p>
                  </div>
                </div>
              ))}
            </div>

            {/* Quick recovery trigger if waiting escalated orders exist */}
            {(waitingCycles.length > 0 || readyUnassignedOrders.length > 0) && (
              <div className="flex flex-wrap items-center justify-between gap-3 bg-[#EDE9DF] border border-[#22221F]/15 rounded-md px-4 py-3">
                <div className="text-xs text-[#22221F]">
                  <span className="font-semibold">
                    {readyUnassignedOrders.length} unassigned READY order(s)
                  </span>{' '}
                  in queue ({waitingCycles.length} open/escalated cycle(s)). Once all steps above pass, re-run dispatch immediately:
                </div>
                <div className="flex flex-wrap gap-2">
                  {readyUnassignedOrders.slice(0, 3).map((ord) => (
                    <div key={ord.id} className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() =>
                          onManualDispatchToRider(ord.id, snapshot.riderId, snapshot.riderName).then(() =>
                            inspectRider(snapshot.riderId),
                          )
                        }
                        className="px-3 py-1.5 text-xs font-semibold bg-[#B86B49] text-white rounded hover:bg-[#9D5738] disabled:opacity-50"
                      >
                        {busyAction === `dispatch-rider-${ord.id}-${snapshot.riderId}`
                          ? 'Sending…'
                          : `Send ${ord.orderNumber} to ${snapshot.riderName.split(' ')[0]}`}
                      </button>
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => onTriggerOrderDispatch(ord.id).then(() => inspectRider(snapshot.riderId))}
                        className="px-2.5 py-1.5 text-xs font-semibold bg-[#22221F] text-[#EDE9DF] rounded hover:bg-[#3A3A35] disabled:opacity-50"
                      >
                        {busyAction === `trigger-${ord.id}` ? 'Wave…' : 'Wave'}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Collapsible Server Response Preview */}
            <div>
              <button
                type="button"
                onClick={() => setShowPayloadJson((prev) => !prev)}
                className="text-xs font-semibold text-[#B86B49] hover:underline"
              >
                {showPayloadJson
                  ? '▾ Hide exact /api/rider/me & /jobs payload preview'
                  : '▸ Inspect exact /api/rider/me & /jobs payload served to this rider'}
              </button>
              {showPayloadJson && (
                <pre className="mt-2 bg-[#1B1B19] text-[#EDE9DF] text-[11px] font-mono p-4 rounded-md overflow-x-auto max-h-72">
                  {JSON.stringify(
                    {
                      inspectedAt: snapshot.inspectedAt,
                      riderId: snapshot.riderId,
                      availabilityStatus: snapshot.availabilityStatus,
                      pendingOffers: snapshot.pendingOffers,
                      activeDelivery: snapshot.activeDelivery,
                      dispatchEligibility: snapshot.dispatchEligibility,
                      realtimeDiagnostics: snapshot.realtimeDiagnostics,
                    },
                    null,
                    2,
                  )}
                </pre>
              )}
            </div>
          </div>
        ) : (
          <p className="text-xs text-[#45443F]">Select a rider above to inspect their live dispatch pipeline.</p>
        )}
      </section>

      {/* Section 2: Chrome-DevTools Style Console & Network Stream */}
      <section className="bg-[#1B1B19] text-[#EDE9DF] border border-[#22221F] rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-[11px] font-mono uppercase tracking-wider text-[#D98B66]">
              Remote Console &amp; Network Inspector
            </p>
            <h2 className="text-base font-semibold text-[#F5F2EA]">
              Live Mobile App + Dispatch Backend Log Stream ({logs.length})
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setAutoRefresh((v) => !v)}
              className={`px-3 py-1.5 text-xs font-mono rounded border ${
                autoRefresh
                  ? 'bg-[#3F6232]/25 border-[#84B370]/40 text-[#BCE3AC]'
                  : 'bg-[#2C2C28] border-white/15 text-[#CFCAC0]'
              }`}
            >
              {autoRefresh ? '● Auto-Poll 5s ON' : '❚❚ Paused'}
            </button>
            <button
              type="button"
              onClick={() => fetchLogs()}
              disabled={logsLoading}
              className="px-3 py-1.5 text-xs font-semibold bg-[#2C2C28] border border-white/15 rounded hover:bg-[#3A3A35] disabled:opacity-50"
            >
              {logsLoading ? 'Loading…' : 'Refresh'}
            </button>
            <button
              type="button"
              onClick={handleClearLogs}
              className="px-3 py-1.5 text-xs font-semibold bg-[#4A2220] border border-[#B8332A]/60 text-[#FFB4AB] rounded hover:bg-[#5E2B28]"
            >
              Clear Logs
            </button>
          </div>
        </div>

        {/* Filter Bar */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
          <select
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value as 'ALL' | TelemetrySource)}
            className="bg-[#262623] border border-white/15 rounded px-2.5 py-1.5 text-xs text-[#EDE9DF]"
            aria-label="Filter logs by source"
          >
            <option value="ALL">All Sources (Mobile + Server)</option>
            <option value="MOBILE_APP">MOBILE_APP (Android Phone)</option>
            <option value="SERVER_DISPATCH">SERVER_DISPATCH</option>
            <option value="SERVER_HTTP">SERVER_HTTP (API Requests)</option>
            <option value="REALTIME">REALTIME (Push &amp; WS)</option>
          </select>

          <select
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value as 'all' | TelemetryLevel)}
            className="bg-[#262623] border border-white/15 rounded px-2.5 py-1.5 text-xs text-[#EDE9DF]"
            aria-label="Filter logs by severity"
          >
            <option value="all">All Levels (info / warn / error)</option>
            <option value="error">Errors Only</option>
            <option value="warn">Warnings Only</option>
            <option value="info">Info Only</option>
          </select>

          <select
            value={riderLogFilter}
            onChange={(e) => setRiderLogFilter(e.target.value)}
            className="bg-[#262623] border border-white/15 rounded px-2.5 py-1.5 text-xs text-[#EDE9DF]"
            aria-label="Filter logs by rider"
          >
            <option value="ALL">All Riders</option>
            {riders.map((r) => (
              <option key={r.id} value={r.id}>
                {r.fullName}
              </option>
            ))}
          </select>

          <input
            type="text"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Search order #, route, 422, GPS..."
            className="bg-[#262623] border border-white/15 rounded px-2.5 py-1.5 text-xs text-[#EDE9DF] placeholder:text-[#8E8A80]"
          />
        </div>

        {logsError && (
          <div className="bg-[#4A2220] border border-[#B8332A] text-[#FFB4AB] rounded px-3 py-2 text-xs">
            {logsError}
          </div>
        )}

        {/* Log Rows */}
        <div className="border border-white/12 rounded-md divide-y divide-white/10 max-h-[460px] overflow-y-auto font-mono text-xs">
          {logs.length === 0 ? (
            <div className="p-6 text-center text-[#9E9B93]">
              No matching diagnostic logs captured yet. Trigger a dispatch or open DevTools on the rider app to stream live events here.
            </div>
          ) : (
            logs.map((log) => {
              const expanded = expandedLogId === log.id;
              return (
                <div key={log.id} className="hover:bg-white/[0.03]">
                  <button
                    type="button"
                    onClick={() => setExpandedLogId(expanded ? null : log.id)}
                    className="w-full text-left px-3 py-2.5 flex flex-wrap items-center gap-2"
                  >
                    <span className="text-[#8E8A80] shrink-0">
                      {new Date(log.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 ${
                        log.source === 'MOBILE_APP'
                          ? 'bg-[#2C4A5E] text-[#9ED8FF]'
                          : log.source === 'REALTIME'
                            ? 'bg-[#4B365F] text-[#E1BFFF]'
                            : log.source === 'SERVER_HTTP'
                              ? 'bg-[#353531] text-[#D7D2C5]'
                              : 'bg-[#573A28] text-[#FFD0B5]'
                      }`}
                    >
                      {log.source}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase shrink-0 ${
                        log.level === 'error'
                          ? 'bg-[#B8332A]/30 text-[#FF8A80]'
                          : log.level === 'warn'
                            ? 'bg-[#8A5A14]/35 text-[#FFD180]'
                            : 'bg-[#3F6232]/30 text-[#A5D6A7]'
                      }`}
                    >
                      {log.level}
                    </span>
                    {typeof log.statusCode === 'number' && (
                      <span className="text-[#D98B66] shrink-0">HTTP {log.statusCode}</span>
                    )}
                    {log.riderName && (
                      <span className="text-[#E0DACD] shrink-0">[{log.riderName}]</span>
                    )}
                    <span className="text-[#F5F2EA] flex-1 min-w-[200px] truncate">{log.message}</span>
                    <span className="text-[#8E8A80] text-[10px]">{expanded ? '▾' : '▸'}</span>
                  </button>
                  {expanded && (
                    <div className="px-4 pb-3 pt-1 bg-[#141412] text-[11px] text-[#CFCAC0] space-y-1">
                      <div>
                        event=<span className="text-[#F5F2EA]">{log.event}</span>
                        {log.route ? (
                          <>
                            {' '}
                            · route=<span className="text-[#9ED8FF]">{log.route}</span>
                          </>
                        ) : null}
                        {log.orderId ? (
                          <>
                            {' '}
                            · orderId=<span className="text-[#FFD0B5]">{log.orderId}</span>
                          </>
                        ) : null}
                      </div>
                      <pre className="whitespace-pre-wrap break-all text-[#A9A49A]">
                        {JSON.stringify(log.details, null, 2)}
                      </pre>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
