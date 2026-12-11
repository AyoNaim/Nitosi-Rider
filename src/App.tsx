import React, { useCallback, useEffect, useState } from 'react';
import { NitosiMark } from './client/components/NitosiLogo';
import { AdminLoginGate } from './client/components/AdminLoginGate';
import { LiveDispatchMapTab } from './client/components/LiveDispatchMapTab';
import { RiderVerificationTab } from './client/components/RiderVerificationTab';
import { DispatchObservabilityTab } from './client/components/DispatchObservabilityTab';
import { DevToolsInspectorTab } from './client/components/DevToolsInspectorTab';
import { ArchitectureApkTab } from './client/components/ArchitectureApkTab';
import { extractApiErrorMessage } from './client/lib/apiError';
import type { OpsDispatchOverview } from './client/types';

type ConsoleTab = 'MAP' | 'RIDERS' | 'DISPATCH' | 'INSPECTOR' | 'APK';


export default function App() {
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [hasClaimedAdmin, setHasClaimedAdmin] = useState(true);
  const [passcodeConfigured, setPasscodeConfigured] = useState(false);
  const [statusLoadError, setStatusLoadError] = useState<string | null>(null);
  const [sessionUser, setSessionUser] = useState<{
    id: string;
    email: string;
    fullName: string;
    role: string;
  } | null>(null);

  const [tab, setTab] = useState<ConsoleTab>('MAP');
  const [overview, setOverview] = useState<OpsDispatchOverview | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const loadSessionAndOverview = useCallback(async () => {
    setStatusLoadError(null);
    try {
      const [statusRes, sessionRes] = await Promise.all([
        fetch('/api/auth/admin/status', { credentials: 'include' }),
        fetch('/api/auth/session', { credentials: 'include' }),
      ]);
      const statusData = await statusRes.json().catch(() => ({}));
      const sessionData = await sessionRes.json().catch(() => ({}));

      if (!statusRes.ok) {
        setStatusLoadError(
          extractApiErrorMessage(statusData, `Operations backend unavailable (HTTP ${statusRes.status}).`),
        );
      } else {
        setHasClaimedAdmin(Boolean(statusData.hasClaimedAdmin));
        setPasscodeConfigured(Boolean(statusData.passcodeConfigured));
      }

      if (!sessionRes.ok) {
        setStatusLoadError((prev) =>
          prev || extractApiErrorMessage(sessionData, `Session check failed (HTTP ${sessionRes.status}).`),
        );
        setSessionUser(null);
        setOverview(null);
        return;
      }

      setSessionUser(sessionData.user ?? null);

      if (sessionData.user?.role === 'ADMIN') {
        const ovRes = await fetch('/api/admin/dispatch/overview', { credentials: 'include' });
        const ovData = await ovRes.json().catch(() => ({}));
        if (ovRes.ok) {
          setOverview(ovData as OpsDispatchOverview);
          setErrorBanner(null);
        } else {
          setOverview(null);
          setErrorBanner(
            extractApiErrorMessage(ovData, `Failed to load Osogbo dispatch overview (HTTP ${ovRes.status}).`),
          );
        }
      } else {
        setOverview(null);
      }
    } catch {
      setStatusLoadError('Network error while connecting to Nítòsí operations backend.');
    } finally {
      setLoadingAuth(false);
    }
  }, []);

  const refreshOverview = useCallback(async () => {
    const res = await fetch('/api/admin/dispatch/overview', { credentials: 'include' });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      setOverview(data as OpsDispatchOverview);
    } else {
      throw new Error(extractApiErrorMessage(data, `Failed to refresh dispatch overview (HTTP ${res.status}).`));
    }
  }, []);

  useEffect(() => {
    loadSessionAndOverview().catch(() => setLoadingAuth(false));
  }, [loadSessionAndOverview]);

  // Live SSE telemetry stream for Operations Console (auto-adapts to serverless polling on Vercel)
  useEffect(() => {
    if (sessionUser?.role !== 'ADMIN') return;
    let pollIntervalMs = 10_000;
    let poll: ReturnType<typeof setInterval> | null = null;

    const schedulePoll = (intervalMs: number) => {
      if (poll) clearInterval(poll);
      poll = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          return;
        }
        refreshOverview().catch(() => {});
      }, intervalMs);
    };

    const es = new EventSource('/api/realtime/stream?channels=ops:dispatch');
    const onLiveUpdate = () => {
      refreshOverview().catch(() => {});
    };

    es.addEventListener('connected', (event) => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as {
          mode?: string;
          pollIntervalMs?: number;
        };
        if (payload.mode === 'serverless_poll') {
          es.close();
          pollIntervalMs =
            typeof payload.pollIntervalMs === 'number' && payload.pollIntervalMs >= 2_000
              ? payload.pollIntervalMs
              : 4_000;
          schedulePoll(pollIntervalMs);
        }
      } catch {
        // Keep existing SSE stream + fallback polling
      }
    });

    es.addEventListener('rider:location', onLiveUpdate);
    es.addEventListener('dispatch:cycle_updated', onLiveUpdate);
    es.addEventListener('delivery:updated', onLiveUpdate);
    es.addEventListener('emergency:sos', onLiveUpdate);
    es.addEventListener('emergency:updated', onLiveUpdate);
    es.addEventListener('message', onLiveUpdate);

    schedulePoll(pollIntervalMs);

    return () => {
      if (poll) clearInterval(poll);
      es.close();
    };
  }, [sessionUser?.role, refreshOverview]);

  const handleSignOut = async () => {
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: { 'X-Requested-With': 'fetch' },
      credentials: 'include',
    });
    setSessionUser(null);
    setOverview(null);
    await loadSessionAndOverview();
  };

  const runAction = async (key: string, fn: () => Promise<string | void>) => {
    setBusyAction(key);
    setErrorBanner(null);
    setFeedbackBanner(null);
    try {
      const msg = await fn();
      await refreshOverview();
      if (msg) setFeedbackBanner(msg);
    } catch (err) {
      await refreshOverview().catch(() => {});
      setErrorBanner(err instanceof Error ? err.message : 'Operation failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleTriggerOrderDispatch = (orderId: string) =>
    runAction(`trigger-${orderId}`, async () => {
      const res = await fetch(`/api/admin/dispatch/orders/${orderId}/trigger`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        credentials: 'include',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(extractApiErrorMessage(data, 'Order not eligible for dispatch.'));
      if (!data.dispatched || (data.offersCreatedCount ?? 0) === 0) {
        if (data.outcome === 'DUPLICATE_SKIPPED_EXISTING_OFFER' && (data.activePendingOffersCount ?? 0) > 0) {
          return `${data.activePendingOffersCount} active PENDING offer(s) already waiting on rider(s); no duplicate created.`;
        }
        throw new Error(
          data.failureReason ||
            `0 offers persisted for order (${data.cycle?.status ?? 'ESCALATED_TO_OPS'}).`,
        );
      }
      const riderNames = Array.isArray(data.offersCreated)
        ? data.offersCreated.map((o: { riderName: string }) => o.riderName).join(', ')
        : `${data.offersCreatedCount} rider(s)`;
      return `Dispatched Wave ${data.cycle?.currentWave ?? 1}: ${data.offersCreatedCount} offer(s) sent to ${riderNames}.`;
    });

  const handleManualDispatchToRider = (
    orderId: string,
    riderId: string,
    riderName?: string,
    options?: { replacePendingOffers?: boolean; allowDeclineOverride?: boolean },
  ) =>
    runAction(`dispatch-rider-${orderId}-${riderId}`, async () => {
      const res = await fetch(`/api/admin/dispatch/orders/${orderId}/dispatch-rider`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        credentials: 'include',
        body: JSON.stringify({ riderId, ...options }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(data, 'Could not dispatch order to rider.'));
      }
      if (!data.dispatched || (data.offersCreatedCount ?? 0) === 0) {
        throw new Error(
          data.failureReason ||
            '0 delivery offers were persisted in the database — rider will not see this order.',
        );
      }
      const targetLabel = data.offersCreated?.[0]?.riderName || riderName || 'selected rider';
      const wsNote =
        Array.isArray(data.warnings) && data.warnings.length > 0 ? ` (${data.warnings[0]})` : '';
      return `Dispatched order to ${targetLabel} (${data.offersCreatedCount} offer persisted${wsNote}).`;
    });

  if (loadingAuth) {
    return (
      <div className="min-h-screen bg-[#EDE9DF] flex items-center justify-center text-sm font-medium text-[#45443F]">
        Loading Nítòsí Operations Console...
      </div>
    );
  }

  if (!sessionUser || sessionUser.role !== 'ADMIN') {
    return (
      <AdminLoginGate
        hasClaimedAdmin={hasClaimedAdmin}
        passcodeConfigured={passcodeConfigured}
        statusLoadError={statusLoadError}
        currentUserEmail={sessionUser?.email ?? null}
        currentUserRole={sessionUser?.role ?? null}
        onAuthenticated={loadSessionAndOverview}
        onRetryStatus={loadSessionAndOverview}
        onSignOut={handleSignOut}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[#EDE9DF] text-[#22221F]">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="border-b border-[#22221F]/12 bg-[#F5F2EA]">
        <div className="max-w-[1440px] mx-auto px-6 py-3.5 flex items-center justify-between gap-8">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setTab('MAP');
            }}
            className="inline-flex items-center gap-2.5 whitespace-nowrap shrink-0"
          >
            <NitosiMark size={28} />
            <span className="font-editorial text-2xl tracking-tight text-[#22221F] whitespace-nowrap shrink-0">
              Nítòsí
            </span>
          </a>

          <nav className="flex items-center gap-6 overflow-x-auto text-sm font-medium text-[#45443F]">
            <button
              type="button"
              onClick={() => setTab('MAP')}
              className={`whitespace-nowrap shrink-0 pb-0.5 transition-colors ${
                tab === 'MAP'
                  ? 'text-[#22221F] font-semibold border-b-2 border-[#B86B49]'
                  : 'hover:text-[#22221F]'
              }`}
            >
              Live Map &amp; SOS
            </button>
            <button
              type="button"
              onClick={() => setTab('RIDERS')}
              className={`whitespace-nowrap shrink-0 pb-0.5 transition-colors ${
                tab === 'RIDERS'
                  ? 'text-[#22221F] font-semibold border-b-2 border-[#B86B49]'
                  : 'hover:text-[#22221F]'
              }`}
            >
              Rider Queue
            </button>
            <button
              type="button"
              onClick={() => setTab('DISPATCH')}
              className={`whitespace-nowrap shrink-0 pb-0.5 transition-colors ${
                tab === 'DISPATCH'
                  ? 'text-[#22221F] font-semibold border-b-2 border-[#B86B49]'
                  : 'hover:text-[#22221F]'
              }`}
            >
              Dispatch Engine
            </button>
            <button
              type="button"
              onClick={() => setTab('INSPECTOR')}
              className={`whitespace-nowrap shrink-0 pb-0.5 transition-colors ${
                tab === 'INSPECTOR'
                  ? 'text-[#22221F] font-semibold border-b-2 border-[#B86B49]'
                  : 'hover:text-[#22221F]'
              }`}
            >
              DevTools &amp; Logs
            </button>
            <button
              type="button"
              onClick={() => setTab('APK')}
              className={`whitespace-nowrap shrink-0 pb-0.5 transition-colors ${
                tab === 'APK'
                  ? 'text-[#22221F] font-semibold border-b-2 border-[#B86B49]'
                  : 'hover:text-[#22221F]'
              }`}
            >
              Android APK
            </button>
          </nav>

          <div className="shrink-0">
            <button
              type="button"
              onClick={handleSignOut}
              className="px-4 py-2 text-xs font-semibold bg-[#22221F] text-[#EDE9DF] rounded-md hover:bg-[#3A3A35] transition-colors whitespace-nowrap shrink-0"
            >
              Sign Out
            </button>
          </div>
        </div>
      </header>

      <main id="top" className="max-w-[1440px] mx-auto px-6 py-6 space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-editorial text-3xl text-[#22221F]">
              Osogbo Rider Operations &amp; Emergency Dispatch
            </h1>
            <p className="text-sm text-[#45443F] mt-1">
              Authoritative fleet control for Nítòsí food and pharmacy deliveries · Signed in as {sessionUser.email}
            </p>
          </div>
        </div>

        {errorBanner && (
          <div className="bg-[#FBE8E6] border border-[#B8332A]/40 rounded-lg px-4 py-3 text-xs font-semibold text-[#B8332A]">
            {errorBanner}
          </div>
        )}

        {feedbackBanner && (
          <div className="bg-[#EEF3E8] border border-[#3F6232]/30 rounded-lg px-4 py-3 text-xs font-semibold text-[#3F6232]">
            {feedbackBanner}
          </div>
        )}

        {!overview ? (
          errorBanner ? (
            <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-8 flex flex-wrap items-center justify-between gap-4 text-sm text-[#45443F]">
              <span>Could not load live fleet data from the database. Resolve the error above and retry.</span>
              <button
                type="button"
                onClick={() => {
                  setErrorBanner(null);
                  loadSessionAndOverview().catch(() => {});
                }}
                className="px-4 py-2 text-xs font-semibold bg-[#22221F] text-[#EDE9DF] rounded-md hover:bg-[#3A3A35]"
              >
                Retry Overview
              </button>
            </div>
          ) : (
            <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-8 text-sm text-[#45443F]">
              Loading Osogbo fleet overview...
            </div>
          )
        ) : tab === 'MAP' ? (
          <LiveDispatchMapTab
            overview={overview}
            busyAction={busyAction}
            onSimulateOrder={(category, deliveryArea, targetPool) =>
              runAction('simulate-order', async () => {
                const res = await fetch('/api/admin/dispatch/orders/simulate', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
                  credentials: 'include',
                  body: JSON.stringify({ category, deliveryArea, targetPool }),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) throw new Error(extractApiErrorMessage(data, 'Could not simulate dispatch order.'));
                if (!data.dispatched || (data.offersCreatedCount ?? 0) === 0) {
                  throw new Error(
                    data.failureReason ||
                      `Created ${data.orderNumber}, but 0 offers were sent to any rider (${data.cycle?.status ?? 'ESCALATED_TO_OPS'}).`,
                  );
                }
                const riderNames = Array.isArray(data.offersCreated)
                  ? data.offersCreated.map((o: { riderName: string }) => o.riderName).join(', ')
                  : `${data.offersCreatedCount} rider(s)`;
                const wsNote =
                  Array.isArray(data.warnings) && data.warnings.length > 0 ? ` · ${data.warnings[0]}` : '';
                return `Dispatched ${data.orderNumber} (${data.targetPool ?? (data.isDemo ? 'DEMO' : 'LIVE')}) -> ${data.offersCreatedCount} offer(s) sent to ${riderNames}${wsNote}.`;
              })
            }
            onTriggerSosDrill={(incidentType) =>
              runAction('sos-drill', async () => {
                const res = await fetch('/api/admin/emergencies/simulate-sos', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
                  credentials: 'include',
                  body: JSON.stringify({ incidentType }),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) throw new Error(extractApiErrorMessage(data, 'Could not trigger SOS rescue drill.'));
                return 'SOS emergency incident created and rescue wave dispatched to backup couriers.';
              })
            }
            onAcknowledgeSos={(incidentId) =>
              runAction(`ack-${incidentId}`, async () => {
                const res = await fetch(`/api/admin/emergencies/${incidentId}/acknowledge`, {
                  method: 'POST',
                  headers: { 'X-Requested-With': 'fetch' },
                  credentials: 'include',
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) throw new Error(extractApiErrorMessage(data, 'Could not acknowledge incident.'));
                return 'Emergency incident acknowledged.';
              })
            }
            onResolveSos={(incidentId, resolutionNote) =>
              runAction(`res-${incidentId}`, async () => {
                const res = await fetch(`/api/admin/emergencies/${incidentId}/resolve`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
                  credentials: 'include',
                  body: JSON.stringify({ resolutionNote }),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) throw new Error(extractApiErrorMessage(data, 'Could not resolve incident.'));
                return 'Emergency incident resolved.';
              })
            }
          />
        ) : tab === 'RIDERS' ? (
          <RiderVerificationTab
            riders={overview.riders}
            busyAction={busyAction}
            onReviewRider={(riderId, decision, reason) =>
              runAction(`review-${riderId}`, async () => {
                const res = await fetch(`/api/admin/riders/${riderId}/review`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
                  credentials: 'include',
                  body: JSON.stringify({ decision, reason }),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) throw new Error(extractApiErrorMessage(data, 'Could not update rider verification.'));
                return `Rider ${decision.toLowerCase()} completed.`;
              })
            }
          />
        ) : tab === 'DISPATCH' ? (
          <DispatchObservabilityTab
            cycles={overview.cycles}
            orders={overview.orders}
            riders={overview.riders}
            auditEvents={overview.auditEvents}
            dispatchConfig={overview.dispatchConfig}
            busyAction={busyAction}
            onTriggerOrderDispatch={handleTriggerOrderDispatch}
            onManualDispatchToRider={handleManualDispatchToRider}
          />
        ) : tab === 'INSPECTOR' ? (
          <DevToolsInspectorTab
            riders={overview.riders}
            cycles={overview.cycles}
            orders={overview.orders}
            busyAction={busyAction}
            onTriggerOrderDispatch={handleTriggerOrderDispatch}
            onManualDispatchToRider={handleManualDispatchToRider}
          />
        ) : (
          <ArchitectureApkTab />
        )}
      </main>
    </div>
  );
}
