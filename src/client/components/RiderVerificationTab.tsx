import React, { useEffect, useState } from 'react';
import { Check, Eye, ShieldOff, XCircle } from 'lucide-react';
import type { OpsRider } from '../types';

interface RiderVerificationTabProps {
  riders: OpsRider[];
  busyAction: string | null;
  onReviewRider: (
    riderId: string,
    decision: 'APPROVED' | 'REJECTED' | 'SUSPENDED',
    reason: string,
  ) => Promise<void>;
}

type StatusFilter = 'ALL' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';

export function RiderVerificationTab({
  riders,
  busyAction,
  onReviewRider,
}: RiderVerificationTabProps) {
  const [filter, setFilter] = useState<StatusFilter>('ALL');
  const [selectedRiderId, setSelectedRiderId] = useState<string | null>(riders[0]?.id ?? null);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState<string | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [reasonText, setReasonText] = useState('');

  const filtered =
    filter === 'ALL' ? riders : riders.filter((r) => r.verificationStatus === filter);
  const selected = riders.find((r) => r.id === selectedRiderId) ?? filtered[0] ?? null;

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    setPhotoPreviewUrl(null);
    setPhotoError(null);

    const doc = selected?.documents[0];
    if (!selected || !doc) return;

    fetch(`/api/admin/riders/${selected.id}/documents/${doc.id}`, {
      credentials: 'include',
    })
      .then(async (res) => {
        if (!res.ok) throw new Error('Unable to load private verification photograph');
        const blob = await res.blob();
        objectUrl = URL.createObjectURL(blob);
        if (active) setPhotoPreviewUrl(objectUrl);
      })
      .catch((err) => {
        if (active) setPhotoError(err instanceof Error ? err.message : 'Preview unavailable');
      });

    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [selected?.id, selected?.documents[0]?.id]);

  return (
    <div className="space-y-6">
      {/* Interactive Filter Tabs */}
      <div className="flex flex-wrap items-center gap-1 p-1 bg-[#E4DFD3] rounded-lg w-fit">
        {(
          [
            ['ALL', 'All Riders'],
            ['PENDING_REVIEW', 'Pending Review'],
            ['APPROVED', 'Approved'],
            ['REJECTED', 'Rejected'],
            ['SUSPENDED', 'Suspended'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter(key)}
            className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
              filter === key
                ? 'bg-[#F5F2EA] text-[#22221F] shadow-sm'
                : 'text-[#45443F] hover:text-[#22221F]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Rider Queue Table */}
        <div className="lg:col-span-7 bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg overflow-hidden">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#22221F]/12 text-xs font-semibold text-[#45443F]">
                <th className="py-3 px-4">Rider</th>
                <th className="py-3 px-4">Operating Area</th>
                <th className="py-3 px-4">Motorcycle</th>
                <th className="py-3 px-4">Verification</th>
                <th className="py-3 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#22221F]/10 text-sm">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-10 px-4 text-center text-xs text-[#45443F]">
                    No riders match this verification filter.
                  </td>
                </tr>
              ) : (
                filtered.map((rider) => (
                  <tr
                    key={rider.id}
                    onClick={() => setSelectedRiderId(rider.id)}
                    className={`cursor-pointer transition-colors hover:bg-[#EDE9DF]/60 ${
                      selected?.id === rider.id ? 'bg-[#EDE9DF]' : ''
                    }`}
                  >
                    <td className="py-3 px-4">
                      <div className="font-semibold text-[#22221F]">
                        {rider.fullName}
                        {rider.isDemo && (
                          <span className="ml-2 px-1.5 py-0.5 text-[10px] font-mono bg-[#B86B49]/20 text-[#8F4C30] rounded">
                            DEMO
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-[#45443F] font-mono">{rider.phone}</div>
                    </td>
                    <td className="py-3 px-4 text-xs text-[#45443F]">{rider.operatingArea}</td>
                    <td className="py-3 px-4 text-xs font-mono text-[#22221F]">
                      {rider.plateNumber || rider.vehicleModel || 'Motorcycle'}
                    </td>
                    <td className="py-3 px-4 text-xs font-semibold text-[#22221F]">
                      {rider.verificationStatus.replace(/_/g, ' ')}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <button
                        type="button"
                        onClick={() => setSelectedRiderId(rider.id)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-[#B86B49] hover:underline whitespace-nowrap"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        Inspect
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Selected Rider Document & Approval Panel */}
        <div className="lg:col-span-5 bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-5 space-y-4">
          {selected ? (
            <>
              <div>
                <p className="text-xs font-semibold text-[#B86B49]">
                  {selected.verificationStatus.replace(/_/g, ' ')} · {selected.availabilityStatus}
                </p>
                <h2 className="text-lg font-bold text-[#22221F] mt-0.5">{selected.fullName}</h2>
                <p className="text-xs text-[#45443F] mt-1">
                  {[selected.email, selected.phone, selected.residentialAddress].filter(Boolean).join(' · ')}
                </p>
              </div>

              <div className="border-t border-b border-[#22221F]/10 py-3 space-y-1 text-xs text-[#45443F]">
                <div>
                  Vehicle: <strong className="text-[#22221F]">{selected.vehicleModel || 'Motorcycle'}</strong>
                  {selected.plateNumber ? (
                    <>
                      {' '}(<span className="font-mono">{selected.plateNumber}</span>)
                    </>
                  ) : null}
                </div>
                {selected.emergencyContactName || selected.emergencyContactPhone ? (
                  <div>
                    Emergency Contact: {selected.emergencyContactName || 'N/A'}
                    {selected.emergencyContactPhone ? ` (${selected.emergencyContactPhone})` : ''}
                  </div>
                ) : null}
                {selected.rejectionReason && (
                  <div className="text-[#B8332A] font-medium">
                    Rejection note: {selected.rejectionReason}
                  </div>
                )}
              </div>

              <div>
                <p className="text-xs font-semibold text-[#22221F] mb-2">
                  Private Motorcycle Ownership Photo
                </p>
                {photoPreviewUrl ? (
                  <img
                    src={photoPreviewUrl}
                    alt={`Motorcycle verification proof for ${selected.fullName}`}
                    referrerPolicy="no-referrer"
                    className="w-full h-48 object-cover rounded-md border border-[#22221F]/15 bg-[#EDE9DF]"
                  />
                ) : (
                  <div className="h-36 rounded-md border border-dashed border-[#22221F]/25 flex items-center justify-center p-4 text-center text-xs text-[#45443F]">
                    {photoError || 'No motorcycle ownership photograph uploaded yet.'}
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#22221F] mb-1">
                  Review Note / Rejection Reason
                </label>
                <input
                  type="text"
                  value={reasonText}
                  onChange={(e) => setReasonText(e.target.value)}
                  placeholder="Required if rejecting or suspending"
                  className="w-full px-3 py-2 text-xs bg-white border border-[#22221F]/20 rounded-md"
                />
              </div>

              <div className="flex flex-wrap gap-2">
                {selected.verificationStatus !== 'APPROVED' &&
                  selected.verificationStatus !== 'SUSPENDED' && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() =>
                        onReviewRider(
                          selected.id,
                          'APPROVED',
                          reasonText.trim() || 'Motorcycle ownership verified by Nítòsí Operations.',
                        )
                      }
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-[#3F6232] text-white rounded-md hover:bg-[#2F4B25] whitespace-nowrap"
                    >
                      <Check className="w-3.5 h-3.5" />
                      Approve Rider
                    </button>
                  )}

                {selected.verificationStatus === 'PENDING_REVIEW' && (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      onReviewRider(
                        selected.id,
                        'REJECTED',
                        reasonText.trim() || 'Plate number was not legible in submitted motorcycle photo.',
                      )
                    }
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-[#B86B49] text-white rounded-md hover:bg-[#9B5536] whitespace-nowrap"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    Reject
                  </button>
                )}

                {selected.verificationStatus === 'APPROVED' && (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      onReviewRider(
                        selected.id,
                        'SUSPENDED',
                        reasonText.trim() || 'Temporarily suspended by Nítòsí operations review.',
                      )
                    }
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-[#B8332A] text-white rounded-md hover:bg-[#96261E] whitespace-nowrap"
                  >
                    <ShieldOff className="w-3.5 h-3.5" />
                    Suspend Rider
                  </button>
                )}

                {selected.verificationStatus === 'SUSPENDED' && (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      onReviewRider(
                        selected.id,
                        'APPROVED',
                        reasonText.trim() || 'Reactivated following Nítòsí operations compliance review.',
                      )
                    }
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-[#22221F] text-[#EDE9DF] rounded-md hover:bg-[#3A3A35] whitespace-nowrap"
                  >
                    Reactivate Rider
                  </button>
                )}
              </div>
            </>
          ) : (
            <p className="text-xs text-[#45443F]">Select a rider to inspect verification proof.</p>
          )}
        </div>
      </div>
    </div>
  );
}
