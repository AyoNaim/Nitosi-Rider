import React, { useState } from 'react';
import type {
  DispatchRuntimeConfigSummary,
  OpsAuditEvent,
  OpsDispatchCycle,
  OpsOrderRow,
  OpsRider,
} from '../types';

interface DispatchObservabilityTabProps {
  cycles: OpsDispatchCycle[];
  orders: OpsOrderRow[];
  riders: OpsRider[];
  auditEvents: OpsAuditEvent[];
  dispatchConfig?: DispatchRuntimeConfigSummary;
  busyAction: string | null;
  onTriggerOrderDispatch: (orderId: string) => Promise<void>;
  onManualDispatchToRider: (orderId: string, riderId: string, riderName?: string) => Promise<void>;
}

export function DispatchObservabilityTab({
  cycles,
  orders,
  riders,
  auditEvents,
  dispatchConfig,
  busyAction,
  onTriggerOrderDispatch,
  onManualDispatchToRider,
}: DispatchObservabilityTabProps) {
  const [selectedCycleId, setSelectedCycleId] = useState<string | null>(cycles[0]?.id ?? null);
  const [selectedRiderByOrder, setSelectedRiderByOrder] = useState<Record<string, string>>({});
  const selectedCycle = cycles.find((c) => c.id === selectedCycleId) ?? cycles[0] ?? null;
  const defaultRadiusMeters = (dispatchConfig?.defaultRadiusKm ?? 10) * 1000;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Recent Dispatch Cycles */}
        <div className="lg:col-span-5 bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-4 space-y-3">
          <h2 className="text-sm font-semibold text-[#22221F]">
            Multi-Wave Dispatch Cycles ({cycles.length})
          </h2>
          {cycles.length === 0 ? (
            <p className="text-xs text-[#45443F] py-6">
              No dispatch cycles recorded yet. Trigger a ready order from Live Map & SOS to inspect scoring.
            </p>
          ) : (
            <div className="divide-y divide-[#22221F]/10 max-h-[420px] overflow-y-auto">
              {cycles.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setSelectedCycleId(c.id)}
                  className={`w-full text-left py-3 px-2.5 rounded-md transition-colors ${
                    selectedCycle?.id === c.id ? 'bg-[#EDE9DF]' : 'hover:bg-[#EDE9DF]/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-mono font-semibold text-[#22221F]">
                      {c.orderNumber}
                      {c.isDemo && (
                        <span className="ml-1.5 px-1.5 py-0.5 text-[10px] bg-[#B86B49]/20 text-[#8F4C30] rounded">
                          DEMO
                        </span>
                      )}
                      {c.offers.length === 0 && (
                        <span className="ml-1.5 px-1.5 py-0.5 text-[10px] font-mono bg-[#B8332A]/15 text-[#B8332A] rounded">
                          0 OFFERS SENT
                        </span>
                      )}
                    </span>
                    <span
                      className={`text-xs font-semibold ${
                        c.status === 'ESCALATED_TO_OPS' || c.offers.length === 0
                          ? 'text-[#B8332A]'
                          : 'text-[#B86B49]'
                      }`}
                    >
                      Wave {c.currentWave} · {c.status}
                    </span>
                  </div>
                  <p className="text-xs text-[#45443F] mt-1">
                    {c.businessName} → {c.deliveryArea} · {(c.currentRadiusMeters / 1000).toFixed(1)} km radius ·{' '}
                    <span className="font-mono">{c.offers.length} offer(s)</span>
                  </p>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Road-ETA Candidate Ranking Breakdown */}
        <div className="lg:col-span-7 bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-5 space-y-4">
          {selectedCycle ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold text-[#22221F]">
                    Candidate Scoring · {selectedCycle.orderNumber}
                  </h2>
                  <p className="text-xs text-[#45443F]">
                    Ranked by road pickup ETA + workload + reliability - idle fairness (lower score wins Wave 1)
                  </p>
                </div>
                <span
                  className={`text-xs font-mono tabular-nums font-semibold ${
                    selectedCycle.offers.length === 0 ? 'text-[#B8332A]' : 'text-[#45443F]'
                  }`}
                >
                  {selectedCycle.offers.length} offer(s) issued
                </span>
              </div>

              {(selectedCycle.offers.length === 0 || selectedCycle.status === 'ESCALATED_TO_OPS') && (
                <div className="bg-[#FBE8E6] border border-[#B8332A]/35 rounded-md px-3.5 py-2.5 text-xs text-[#6E1E18] space-y-1">
                  <p className="font-bold text-[#B8332A]">
                    {selectedCycle.offers.length === 0
                      ? '0 Offers Sent — No Rider App Received This Order'
                      : `Cycle Status: ${selectedCycle.status}`}
                  </p>
                  <p>
                    {selectedCycle.escalationReason ||
                      selectedCycle.candidatesSnapshot
                        .map((cand) => cand.exclusionReason || cand.excludedReason)
                        .filter(Boolean)
                        .slice(0, 2)
                        .join('; ') ||
                      'All candidate riders were excluded or declined; waiting for an eligible online rider with fresh GPS.'}
                  </p>
                </div>
              )}

              <div className="overflow-x-auto border border-[#22221F]/10 rounded-md bg-white">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#22221F]/10 text-[#45443F]">
                      <th className="py-2.5 px-3">Candidate</th>
                      <th className="py-2.5 px-3 text-right">Straight-Line</th>
                      <th className="py-2.5 px-3 text-right">Road ETA</th>
                      <th className="py-2.5 px-3 text-right">Fairness</th>
                      <th className="py-2.5 px-3 text-right">Score</th>
                      <th className="py-2.5 px-3">State</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#22221F]/10 font-mono tabular-nums">
                    {selectedCycle.candidatesSnapshot.map((cand) => {
                      const excludedText = cand.exclusionReason || cand.excludedReason;
                      return (
                        <tr key={cand.riderId}>
                          <td className="py-2.5 px-3 font-sans font-semibold text-[#22221F]">
                            {cand.riderName}
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            {(cand.straightLineMeters / 1000).toFixed(2)} km
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            {excludedText ? '—' : `${Math.max(1, Math.round(cand.roadEtaSeconds / 60))} min`}
                          </td>
                          <td className="py-2.5 px-3 text-right text-[#3F6232]">
                            -{cand.idleTimeFairnessBonus.toFixed(1)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-semibold">
                            {excludedText ? '—' : cand.candidateScore.toFixed(1)}
                          </td>
                          <td className="py-2.5 px-3 font-sans text-[#45443F]">
                            {excludedText ||
                              (cand.straightLineMeters > defaultRadiusMeters
                                ? `Out-of-town eligible (${cand.usedFallback ? 'Road corridor est.' : cand.routingProvider})`
                                : cand.usedFallback
                                  ? 'Road corridor est.'
                                  : `Router (${cand.routingProvider})`)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {selectedCycle.offers.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-xs font-semibold text-[#22221F]">Issued Wave Offers</p>
                  <div className="divide-y divide-[#22221F]/10 text-xs bg-white border border-[#22221F]/10 rounded-md px-3">
                    {selectedCycle.offers.map((offer) => (
                      <div key={offer.id} className="py-2 flex items-center justify-between gap-2">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span>
                            Wave {offer.dispatchWave} · <strong>{offer.riderName}</strong>
                          </span>
                          {offer.dispatchSource && offer.dispatchSource !== 'AUTO_WAVE' && (
                            <span className="px-1.5 py-0.5 text-[10px] font-mono bg-[#22221F]/10 text-[#22221F] rounded">
                              {offer.dispatchSource}
                            </span>
                          )}
                          {offer.isEmergencyRescue ? (
                            <span className="text-[#B8332A] font-semibold">(Emergency Rescue)</span>
                          ) : null}
                        </span>
                        <span className="font-mono font-semibold text-[#45443F]">
                          {offer.status}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <p className="text-xs text-[#45443F]">Select a dispatch cycle to inspect ranking telemetry.</p>
          )}
        </div>
      </div>

      {/* Orders & Pharmacy Safety Gate Visibility */}
      <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-4 space-y-3">
        <h2 className="text-sm font-semibold text-[#22221F]">
          Nítòsí Delivery Orders & Pharmacy Safety Gates
        </h2>
        <div className="overflow-x-auto bg-white border border-[#22221F]/10 rounded-md">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#22221F]/10 text-[#45443F]">
                <th className="py-2.5 px-3">Order</th>
                <th className="py-2.5 px-3">Merchant</th>
                <th className="py-2.5 px-3">Order / Payment</th>
                <th className="py-2.5 px-3">Pharmacy Gate</th>
                <th className="py-2.5 px-3 text-right">Dispatch</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#22221F]/10">
              {orders.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-6 px-3 text-center text-xs text-[#45443F]">
                    No live orders awaiting dispatch.
                  </td>
                </tr>
              ) : (
                orders.map((ord) => {
                  const poolRiders = riders.filter((r) => r.isDemo === ord.isDemo);
                  const preferredDefault =
                    poolRiders.find((r) => r.dispatchEligibility?.eligible)?.id ??
                    poolRiders[0]?.id ??
                    '';
                  const chosenRiderId = selectedRiderByOrder[ord.id] ?? preferredDefault;
                  const chosenRider = poolRiders.find((r) => r.id === chosenRiderId);

                  return (
                    <tr key={ord.id}>
                      <td className="py-2.5 px-3 font-mono font-semibold">
                        <div>
                          {ord.orderNumber}
                          <span
                            className={`ml-1.5 px-1.5 py-0.5 text-[10px] rounded ${
                              ord.isDemo
                                ? 'bg-[#B86B49]/20 text-[#8F4C30]'
                                : 'bg-[#3F6232]/15 text-[#3F6232]'
                            }`}
                          >
                            {ord.isDemo ? 'DEMO' : 'LIVE'}
                          </span>
                        </div>
                        {ord.pendingOffersCount ? (
                          <p className="text-[11px] font-sans font-medium text-[#3F6232] mt-0.5">
                            {ord.pendingOffersCount} pending: {(ord.activeOfferRiderNames || []).join(', ')}
                          </p>
                        ) : ord.cycleStatus ? (
                          <p className="text-[11px] font-sans text-[#6E6C65] mt-0.5">
                            Cycle: {ord.cycleStatus}
                          </p>
                        ) : null}
                      </td>
                      <td className="py-2.5 px-3">
                        {ord.businessName} → {ord.deliveryArea}
                      </td>
                      <td className="py-2.5 px-3 font-mono">
                        {ord.status} · {ord.paymentStatus}
                        {ord.deliveryStatus ? ` (${ord.deliveryStatus})` : ''}
                      </td>
                      <td className="py-2.5 px-3">
                        {ord.requiresPrescriptionValidation
                          ? ord.prescriptionVerified
                            ? 'Pharmacist Verified'
                            : 'Blocked: Awaiting Rx Verification'
                          : 'Standard'}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          <select
                            aria-label={`Select rider for ${ord.orderNumber}`}
                            value={chosenRiderId}
                            disabled={busyAction !== null || Boolean(ord.riderId) || poolRiders.length === 0}
                            onChange={(e) =>
                              setSelectedRiderByOrder((prev) => ({
                                ...prev,
                                [ord.id]: e.target.value,
                              }))
                            }
                            className="px-2 py-1 text-xs bg-white border border-[#22221F]/20 rounded max-w-[190px]"
                          >
                            {poolRiders.length === 0 ? (
                              <option value="">No {ord.isDemo ? 'DEMO' : 'LIVE'} riders</option>
                            ) : (
                              poolRiders.map((r) => (
                                <option key={r.id} value={r.id}>
                                  {r.fullName} ({r.dispatchEligibility?.eligible ? 'ELIGIBLE' : r.availabilityStatus})
                                </option>
                              ))
                            )}
                          </select>
                          <button
                            type="button"
                            disabled={busyAction !== null || !chosenRiderId || Boolean(ord.riderId)}
                            onClick={() =>
                              onManualDispatchToRider(ord.id, chosenRiderId, chosenRider?.fullName)
                            }
                            className="px-2.5 py-1 text-xs font-semibold bg-[#B86B49] text-white rounded hover:bg-[#9D5738] disabled:opacity-50 whitespace-nowrap"
                          >
                            Dispatch to Rider
                          </button>
                          <button
                            type="button"
                            disabled={busyAction !== null || Boolean(ord.riderId)}
                            onClick={() => onTriggerOrderDispatch(ord.id)}
                            className="px-2.5 py-1 text-xs font-semibold bg-[#22221F] text-[#EDE9DF] rounded hover:bg-[#3A3A35] disabled:opacity-50 whitespace-nowrap"
                          >
                            Trigger Wave
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Recent Dispatch Audit Events */}
      <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-4 space-y-2">
        <h2 className="text-sm font-semibold text-[#22221F]">Dispatch Audit Trail</h2>
        {auditEvents.length === 0 ? (
          <p className="text-xs text-[#45443F] py-3">No dispatch audit events recorded yet.</p>
        ) : (
          <div className="divide-y divide-[#22221F]/10 text-xs max-h-64 overflow-y-auto">
            {auditEvents.slice(0, 20).map((ev) => (
              <div key={ev.id} className="py-2 flex items-center justify-between gap-4">
                <span>
                  <strong className="font-mono">{ev.eventType}</strong>
                  {ev.orderNumber ? ` · ${ev.orderNumber}` : ''}
                  {ev.riderName ? ` · ${ev.riderName}` : ''}
                </span>
                <span className="font-mono tabular-nums text-[#45443F] shrink-0">
                  {new Date(ev.createdAt).toLocaleTimeString()}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
