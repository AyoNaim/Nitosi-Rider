import * as SecureStore from 'expo-secure-store';
import * as WebBrowser from 'expo-web-browser';
import * as Linking from 'expo-linking';
import { createAuthClient } from 'better-auth/react';
import { expoClient } from '@better-auth/expo/client';

WebBrowser.maybeCompleteAuthSession();

export const API_BASE_URL =
  process.env.EXPO_PUBLIC_API_URL?.replace(/\/$/, '') || 'http://10.0.2.2:3000';

const TOKEN_STORE_KEY = 'nitosi_rider_session_token';

/**
 * Better Auth Expo client wired to Nítòsí's `/api/better-auth` endpoint and persisted
 * securely in Android Keystore / iOS Keychain via `expo-secure-store`.
 */
export const betterAuthClient = createAuthClient({
  baseURL: `${API_BASE_URL}/api/better-auth`,
  plugins: [
    expoClient({
      scheme: 'nitosi-rider',
      storagePrefix: 'nitosi_rider',
      storage: SecureStore,
    }),
  ],
});

export async function getStoredRiderToken(): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(TOKEN_STORE_KEY);
  } catch {
    return null;
  }
}

export async function setStoredRiderToken(token: string): Promise<void> {
  await SecureStore.setItemAsync(TOKEN_STORE_KEY, token);
}

export async function clearStoredRiderToken(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(TOKEN_STORE_KEY);
  } catch {
    // Best-effort clear
  }
}

function readServerErrorMessage(payload: unknown, fallback: string): string {
  if (!payload || typeof payload !== 'object') return fallback;
  const obj = payload as Record<string, unknown>;
  if (typeof obj.error === 'string' && obj.error.trim()) return obj.error.trim();
  if (obj.error && typeof obj.error === 'object') {
    const msg = (obj.error as Record<string, unknown>).message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
  }
  return fallback;
}

/**
 * Opens Nítòsí's existing Google OAuth endpoint using a secure deep-link handoff
 * back to `nitosi-rider://auth`.
 */
export async function startGoogleOAuthFlow(): Promise<{
  ok: boolean;
  token?: string;
  error?: string;
}> {
  const redirectBack = Linking.createURL('auth');
  const urlRes = await fetch(
    `${API_BASE_URL}/api/auth/google/url?flowMode=redirect&appRedirect=${encodeURIComponent(redirectBack)}&returnRoute=${encodeURIComponent(redirectBack)}`,
  );
  if (!urlRes.ok) {
    const err = await urlRes.json().catch(() => ({}));
    return {
      ok: false,
      error: readServerErrorMessage(err, 'Google sign-in is not configured on the server.'),
    };
  }
  const { url } = (await urlRes.json()) as { url: string };
  const result = await WebBrowser.openAuthSessionAsync(url, redirectBack);
  if (result.type !== 'success' || !result.url) {
    return { ok: false, error: 'Google sign-in was cancelled.' };
  }

  const parsed = Linking.parse(result.url);
  const code = typeof parsed.queryParams?.google_auth_code === 'string' ? parsed.queryParams.google_auth_code : null;
  if (!code) {
    const errMsg = typeof parsed.queryParams?.google_auth_error === 'string' ? parsed.queryParams.google_auth_error : 'Google authentication failed.';
    return { ok: false, error: errMsg };
  }

  const exchangeRes = await fetch(`${API_BASE_URL}/api/auth/google/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const payload = await exchangeRes.json().catch(() => ({}));
  if (!exchangeRes.ok || !payload.token) {
    return {
      ok: false,
      error: readServerErrorMessage(payload, 'Could not exchange Google authorization code.'),
    };
  }
  await setStoredRiderToken(payload.token);
  return { ok: true, token: payload.token };
}
