import React, { useState } from 'react';
import { NitosiMark } from './NitosiLogo';
import { extractApiErrorMessage } from '../lib/apiError';

interface AdminLoginGateProps {
  hasClaimedAdmin: boolean;
  passcodeConfigured: boolean;
  statusLoadError?: string | null;
  currentUserEmail: string | null;
  currentUserRole: string | null;
  onAuthenticated: () => Promise<void>;
  onRetryStatus?: () => Promise<void>;
  onSignOut: () => Promise<void>;
}

export function AdminLoginGate({
  hasClaimedAdmin,
  passcodeConfigured,
  statusLoadError,
  currentUserEmail,
  currentUserRole,
  onAuthenticated,
  onRetryStatus,
  onSignOut,
}: AdminLoginGateProps) {
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('Nítòsí Osogbo Dispatch Lead');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/admin/claim', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
        },
        credentials: 'include',
        body: JSON.stringify({ email, fullName, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(extractApiErrorMessage(data, `Unable to authenticate operations account (HTTP ${res.status}).`));
        return;
      }
      await onAuthenticated();
    } catch {
      setError('Network error while connecting to Nítòsí backend.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#EDE9DF] text-[#22221F] flex items-center justify-center p-6">
      <div className="w-full max-w-lg bg-[#F5F2EA] border border-[#22221F]/15 rounded-xl p-8">
        <div className="flex items-center gap-3 mb-6">
          <NitosiMark size={36} />
          <div>
            <p className="text-xs font-semibold tracking-wider text-[#B86B49]">
              Osogbo Courier Operations
            </p>
            <h1 className="font-editorial text-3xl tracking-tight text-[#22221F]">
              Nítòsí Dispatch & Emergency Console
            </h1>
          </div>
        </div>

        {statusLoadError && (
          <div className="mb-5 border border-[#B8332A]/40 bg-[#FBE8E6] rounded-lg p-3.5 text-xs text-[#B8332A] flex items-center justify-between gap-3">
            <span className="font-semibold">{statusLoadError}</span>
            {onRetryStatus && (
              <button
                type="button"
                onClick={onRetryStatus}
                className="px-3 py-1 bg-[#B8332A] text-white font-semibold rounded hover:bg-[#96261E] shrink-0"
              >
                Retry
              </button>
            )}
          </div>
        )}

        {currentUserEmail && currentUserRole !== 'ADMIN' ? (
          <div className="mb-6 border border-[#B8332A]/40 bg-[#FBE8E6] rounded-lg p-4 text-sm">
            <p className="font-semibold text-[#B8332A] mb-1">
              Signed in as {currentUserEmail} ({currentUserRole})
            </p>
            <p className="text-[#45443F] mb-3">
              Dispatch operations, rider approvals, and emergency rescue commands require an Ops Administrator session.
            </p>
            <button
              type="button"
              onClick={onSignOut}
              className="px-4 py-2 text-xs font-semibold bg-[#22221F] text-[#EDE9DF] rounded-md hover:bg-[#3A3A35] transition-colors whitespace-nowrap"
            >
              Sign Out Current Session
            </button>
          </div>
        ) : (
          <>
            <p className="text-sm text-[#45443F] leading-relaxed mb-6">
              {passcodeConfigured
                ? 'Sign in with a dedicated operations email and the server operations passcode.'
                : !hasClaimedAdmin
                  ? 'No operations administrator has been claimed yet on this database. Create the first Nítòsí Dispatch Admin credentials below.'
                  : 'Sign in with your claimed Nítòsí Operations Administrator credentials.'}
            </p>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-[#22221F] mb-1.5">
                  Operations Email
                </label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="ops.lead@nitosi.ng"
                  className="w-full px-3.5 py-2.5 bg-white border border-[#22221F]/20 rounded-md text-sm text-[#22221F]"
                />
              </div>

              {!hasClaimedAdmin && !passcodeConfigured && (
                <div>
                  <label className="block text-xs font-semibold text-[#22221F] mb-1.5">
                    Administrator Name
                  </label>
                  <input
                    type="text"
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    className="w-full px-3.5 py-2.5 bg-white border border-[#22221F]/20 rounded-md text-sm text-[#22221F]"
                  />
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-[#22221F] mb-1.5">
                  {passcodeConfigured ? 'Operations Passcode' : 'Administrator Password (min 8 chars)'}
                </label>
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter password"
                  className="w-full px-3.5 py-2.5 bg-white border border-[#22221F]/20 rounded-md text-sm text-[#22221F]"
                />
              </div>

              {error && (
                <div className="border border-[#B8332A]/40 bg-[#FBE8E6] rounded-md px-3.5 py-2.5 text-xs font-semibold text-[#B8332A]">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="w-full py-2.5 px-4 bg-[#22221F] text-[#EDE9DF] text-sm font-semibold rounded-md hover:bg-[#3A3A35] transition-colors disabled:opacity-60 whitespace-nowrap"
              >
                {submitting
                  ? 'Authenticating...'
                  : !hasClaimedAdmin && !passcodeConfigured
                    ? 'Claim Operations Console'
                    : 'Sign In to Operations Console'}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
