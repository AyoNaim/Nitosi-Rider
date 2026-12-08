import crypto from 'node:crypto';
import { parseJsonColumn, toBool, type DbExecutor } from '../../db/client';
import type { AuthUser } from '../../../shared/types';
import { normalizeNigerianPhone } from './africasTalkingAdapter';
import type { UssdMenuState, UssdProviderName, UssdSessionContext } from './types';

export const USSD_SESSION_TTL_MS = 5 * 60 * 1000;

export type UssdSessionRow = {
  id: string;
  provider: UssdProviderName;
  provider_session_id: string;
  phone_number: string;
  service_code: string;
  menu_state: UssdMenuState;
  context_json: UssdSessionContext | string;
  last_input_seq: number;
  order_id: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
};

export function parseSessionContext(rawJson: unknown): UssdSessionContext {
  const parsed = parseJsonColumn<unknown>(rawJson, {});
  return parsed && typeof parsed === 'object' ? (parsed as UssdSessionContext) : {};
}

export async function getCachedUssdCallbackResponse(
  db: DbExecutor,
  provider: UssdProviderName,
  providerSessionId: string,
  inputSeq: number,
  rawText: string,
): Promise<string | null> {
  const row = await db.queryOne<{ response_text: string }>(
    `SELECT response_text FROM ussd_callback_events
     WHERE provider = $1 AND provider_session_id = $2 AND input_seq = $3 AND raw_text = $4
     LIMIT 1`,
    [provider, providerSessionId, inputSeq, rawText],
  );
  return row ? row.response_text : null;
}

export async function recordUssdCallbackResponse(
  db: DbExecutor,
  provider: UssdProviderName,
  providerSessionId: string,
  inputSeq: number,
  rawText: string,
  responseText: string,
): Promise<void> {
  await db.execute(
    `INSERT INTO ussd_callback_events (
      id, provider, provider_session_id, input_seq, raw_text, response_text, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (provider, provider_session_id, input_seq, raw_text) DO NOTHING`,
    [
      crypto.randomUUID(),
      provider,
      providerSessionId,
      inputSeq,
      rawText,
      responseText,
      new Date().toISOString(),
    ],
  );
}

export async function getUssdSession(
  db: DbExecutor,
  provider: UssdProviderName,
  providerSessionId: string,
): Promise<UssdSessionRow | undefined> {
  return db.queryOne<UssdSessionRow>(
    'SELECT * FROM ussd_sessions WHERE provider = $1 AND provider_session_id = $2 LIMIT 1',
    [provider, providerSessionId],
  );
}

export async function createUssdSession(
  db: DbExecutor,
  params: {
    provider: UssdProviderName;
    providerSessionId: string;
    phoneNumber: string;
    serviceCode: string;
    menuState: UssdMenuState;
    context: UssdSessionContext;
    lastInputSeq: number;
  },
): Promise<UssdSessionRow> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expiresAtIso = new Date(now + USSD_SESSION_TTL_MS).toISOString();
  const id = crypto.randomUUID();

  await db.execute(
    `INSERT INTO ussd_sessions (
      id, provider, provider_session_id, phone_number, service_code,
      menu_state, context_json, last_input_seq, order_id, created_at, updated_at, expires_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, NULL, $9, $10, $11)`,
    [
      id,
      params.provider,
      params.providerSessionId,
      params.phoneNumber,
      params.serviceCode,
      params.menuState,
      JSON.stringify(params.context),
      params.lastInputSeq,
      nowIso,
      nowIso,
      expiresAtIso,
    ],
  );

  return (await getUssdSession(db, params.provider, params.providerSessionId))!;
}

export async function updateUssdSession(
  db: DbExecutor,
  sessionId: string,
  params: {
    menuState: UssdMenuState;
    context: UssdSessionContext;
    lastInputSeq: number;
    orderId?: string | null;
  },
): Promise<void> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expiresAtIso = new Date(now + USSD_SESSION_TTL_MS).toISOString();

  if (params.orderId !== undefined) {
    await db.execute(
      `UPDATE ussd_sessions
       SET menu_state = $1, context_json = $2::jsonb, last_input_seq = $3, order_id = $4, updated_at = $5, expires_at = $6
       WHERE id = $7`,
      [
        params.menuState,
        JSON.stringify(params.context),
        params.lastInputSeq,
        params.orderId,
        nowIso,
        expiresAtIso,
        sessionId,
      ],
    );
  } else {
    await db.execute(
      `UPDATE ussd_sessions
       SET menu_state = $1, context_json = $2::jsonb, last_input_seq = $3, updated_at = $4, expires_at = $5
       WHERE id = $6`,
      [
        params.menuState,
        JSON.stringify(params.context),
        params.lastInputSeq,
        nowIso,
        expiresAtIso,
        sessionId,
      ],
    );
  }
}

export async function findCustomerIdsByNormalizedPhone(db: DbExecutor, normalizedPhone: string): Promise<string[]> {
  const res = await db.query<{ id: string; phone: string | null; phone_normalized: string | null }>(
    "SELECT id, phone, phone_normalized FROM users WHERE role = 'CUSTOMER'",
  );

  const matchedIds: string[] = [];
  for (const row of res.rows) {
    const candidate = row.phone_normalized || row.phone;
    if (!candidate) continue;
    try {
      if (normalizeNigerianPhone(candidate) === normalizedPhone) {
        matchedIds.push(row.id);
      }
    } catch {
      // Ignore malformed stored phone
    }
  }
  return matchedIds;
}

export async function findOrCreateUssdCustomer(
  db: DbExecutor,
  normalizedPhone: string,
  preferredArea = 'Oke-Fia',
): Promise<AuthUser> {
  const existingCustomerIds = await findCustomerIdsByNormalizedPhone(db, normalizedPhone);

  if (existingCustomerIds.length > 0) {
    const existing = await db.queryOne<Record<string, unknown>>(
      'SELECT * FROM users WHERE id = $1 LIMIT 1',
      [existingCustomerIds[0]],
    );

    if (existing) {
      if (!existing.phone_normalized) {
        await db.execute('UPDATE users SET phone_normalized = $1, updated_at = $2 WHERE id = $3', [
          normalizedPhone,
          new Date().toISOString(),
          String(existing.id),
        ]);
      }

      return {
        id: String(existing.id),
        email: existing.email ? String(existing.email) : '',
        fullName: String(existing.full_name),
        phone: String(existing.phone || normalizedPhone),
        role: 'CUSTOMER',
        organisationId: null,
        organisationName: null,
        defaultArea: String(existing.default_area || preferredArea),
        savedAddress: String(existing.saved_address || ''),
        notifySms: toBool(existing.notify_sms ?? true),
        notifyEmail: toBool(existing.notify_email ?? false),
      };
    }
  }

  const nowIso = new Date().toISOString();
  const userId = crypto.randomUUID();
  const displayName = `USSD Customer ${normalizedPhone.slice(-4)}`;

  await db.execute(
    `INSERT INTO users (
      id, email, password_hash, full_name, phone, phone_normalized, is_ussd_guest,
      role, default_area, saved_address, notify_sms, notify_email, is_suspended,
      created_at, updated_at
    ) VALUES ($1, NULL, NULL, $2, $3, $4, TRUE, 'CUSTOMER', $5, '', TRUE, FALSE, FALSE, $6, $7)`,
    [userId, displayName, normalizedPhone, normalizedPhone, preferredArea, nowIso, nowIso],
  );

  return {
    id: userId,
    email: '',
    fullName: displayName,
    phone: normalizedPhone,
    role: 'CUSTOMER',
    organisationId: null,
    organisationName: null,
    defaultArea: preferredArea,
    savedAddress: '',
    notifySms: true,
    notifyEmail: false,
  };
}
