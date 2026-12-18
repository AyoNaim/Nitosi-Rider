import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type http from 'node:http';
import crypto from 'node:crypto';
import { createApiApp } from '../src/server/app';
import { closeDb, getDb, setTestDb } from '../src/server/db/client';
import { createLocalDevPgExecutor } from '../src/server/db/localDevPg';
import { runMigrations } from '../src/server/db/migrations';
import { resetDispatchConstraintsCacheForTest } from '../src/server/db/reconcileDispatchConstraints';
import { seedInitialData } from '../src/server/db/seed';
import { dispatchOrderWaveDetailed, processExpiredDispatchOffers } from '../src/server/services/dispatchService';
import type { DeliveryOfferRecord, DispatchExecutionResult } from '../src/shared/types';
import { fetchRiderMeForTest, installTestOtpCapture, verifyTestEmailOtp } from './helpers/otpTestHelper';

const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// Exact production rider coordinates from Akure screenshot (7.28276, 5.15152, ±4m)
const AKURE_GPS = { latitude: 7.28276, longitude: 5.15152, accuracyMeters: 4 };
// Osogbo dispatch center / nearby rider coordinates
const OSOGBO_GPS = { latitude: 7.7725, longitude: 4.552, accuracyMeters: 8 };

let server: http.Server;
let baseUrl = '';
const originalFetch = globalThis.fetch;

async function api<T = Record<string, unknown>>(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    body = JSON.stringify(options.body);
  }
  const res = await originalFetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? ((await res.json()) as T) : ((await res.text()) as unknown as T);
  return { status: res.status, data };
}

async function login(email: string, password: string) {
  const res = await api<{ token: string; user: { id: string; role: string } }>('/api/auth/login', {
    method: 'POST',
    body: { email, password },
  });
  expect(res.status).toBe(200);
  return res.data;
}

async function registerRider(
  adminToken: string,
  opts: { email: string; fullName: string; phone: string; plate: string; approve?: boolean },
): Promise<{ token: string; riderId: string; userId: string }> {
  const restoreOtp = installTestOtpCapture();
  let token = '';
  let userId = '';
  try {
    const reg = await api<{ requiresEmailVerification: boolean }>('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: opts.fullName,
        email: opts.email,
        phone: opts.phone,
        password: 'RiderPassword2026!',
        residentialAddress: 'Akure / Osogbo Corridor',
        operatingArea: 'Oke-Fia',
        vehicleType: 'MOTORCYCLE',
        plateNumber: opts.plate,
        vehicleModel: 'Bajaj Boxer BM150',
        emergencyContactName: 'Emergency Contact',
        emergencyContactPhone: '+234 805 000 0000',
      },
    });
    expect(reg.status).toBe(201);
    const verified = await verifyTestEmailOtp(baseUrl, opts.email);
    token = verified.token;
    userId = verified.user.id;
  } finally {
    restoreOtp();
  }

  const me = await fetchRiderMeForTest(baseUrl, token);
  const riderId = me.rider.id;

  if (opts.approve !== false) {
    const upload = await api('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token,
      body: { imageBase64: VALID_PNG_BASE64, mimeType: 'image/png', filename: 'bike.png' },
    });
    expect(upload.status).toBe(201);
    const submit = await api('/api/rider/verification/submit', { method: 'POST', token });
    expect(submit.status).toBe(200);
    const approve = await api(`/api/admin/riders/${riderId}/review`, {
      method: 'POST',
      token: adminToken,
      body: { decision: 'APPROVED', reason: 'Verified test rider' },
    });
    expect(approve.status).toBe(200);
  }

  return { token, riderId, userId };
}

async function createPaidReadyOrder(
  customerToken: string,
  merchantToken: string,
  businessId: string,
  menuItemId: string,
  isDemo = false,
): Promise<{ orderId: string; orderNumber: string }> {
  const createRes = await api<{ order: { id: string; orderNumber: string } }>('/api/orders', {
    method: 'POST',
    token: customerToken,
    body: {
      businessId,
      fulfilmentMethod: 'DELIVERY',
      deliveryArea: 'Dada Estate',
      deliveryAddress: '12 Dispatch Street, Dada Estate, Osogbo',
      deliveryInstructions: 'Call on arrival',
      paymentProvider: 'PAYSTACK',
      items: [{ menuItemId, quantity: 1 }],
    },
  });
  expect(createRes.status).toBe(201);
  const { id: orderId, orderNumber } = createRes.data.order;

  if (isDemo) {
    await getDb().execute('UPDATE orders SET is_demo = TRUE WHERE id = $1', [orderId]);
  }

  const initPay = await api<{
    provider: 'PAYSTACK' | 'FLUTTERWAVE';
    reference: string;
    amountKobo: number;
    sandboxVerificationToken?: string;
  }>('/api/payments/initialize', {
    method: 'POST',
    token: customerToken,
    body: { orderId, paymentProvider: 'PAYSTACK' },
  });
  expect(initPay.status).toBe(200);

  const completePay = await api('/api/payments/sandbox/complete', {
    method: 'POST',
    token: customerToken,
    headers: initPay.data.sandboxVerificationToken
      ? { 'x-nitosi-sandbox-sig': initPay.data.sandboxVerificationToken }
      : {},
    body: {
      provider: initPay.data.provider,
      eventId: `evt-${crypto.randomUUID()}`,
      reference: initPay.data.reference,
      amountKobo: initPay.data.amountKobo,
      gatewayTransactionId: `gw-${crypto.randomUUID().slice(0, 8)}`,
      status: 'successful',
    },
  });
  expect(completePay.status).toBe(200);

  // Move ACCEPTED -> PREPARING -> READY (using merchant endpoints)
  for (const nextStatus of ['ACCEPTED', 'PREPARING', 'READY']) {
    const res = await api(`/api/merchant/orders/${orderId}/status`, {
      method: 'POST',
      token: merchantToken,
      body: { nextStatus, note: `Kitchen ${nextStatus.toLowerCase()}` },
    });
    expect(res.status).toBe(200);
  }
  return { orderId, orderNumber };
}

describe('Authoritative Dispatch Delivery, Manual Admin Dispatch & 18 Regression Edge Cases', () => {
  const prevDemo = process.env.ENABLE_DEMO_DATA;
  const prevOutOfTown = process.env.DISPATCH_OUT_OF_TOWN_TESTING;
  const prevRadiusKm = process.env.DISPATCH_MAX_RADIUS_KM;
  const prevSupaUrl = process.env.SUPABASE_URL;
  const prevSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevSupaAnon = process.env.SUPABASE_ANON_KEY;
  const prevSupaJwt = process.env.SUPABASE_JWT_SECRET;

  let adminToken = '';
  let adminUserId = '';
  let customerToken = '';
  let merchantToken = '';
  let businessId = '';
  let menuItemId = '';

  beforeAll(async () => {
    process.env.ENABLE_DEMO_DATA = 'true';
    const executor = await createLocalDevPgExecutor();
    setTestDb(executor);
    await runMigrations();
    await seedInitialData();

    const app = createApiApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr !== 'string') baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const adminClaim = await api<{ token: string; user: { id: string } }>('/api/auth/admin/claim', {
      method: 'POST',
      body: {
        email: 'ops.e2e.auth@nitosi.ng',
        fullName: 'Ops Dispatch Lead',
        password: 'OpsSecurePassword2026!',
      },
    });
    expect(adminClaim.status).toBe(200);
    adminToken = adminClaim.data.token;
    adminUserId = adminClaim.data.user.id;
    customerToken = (await login('ada.customer@nitosi.ng', 'CustomerDemo2026!')).token;
    merchantToken = (await login('kitchen@oriolokun.ng', 'MerchantDemo2026!')).token;

    const db = getDb();
    const bizRow = await db.queryOne<{ id: string }>(
      `SELECT b.id FROM businesses b
       JOIN organisations o ON o.id = b.organisation_id
       WHERE o.slug = 'ori-olokun-org' LIMIT 1`,
    );
    expect(bizRow).toBeTruthy();
    businessId = bizRow!.id;
    const menuRow = await db.queryOne<{ id: string }>(
      `SELECT id FROM menu_items WHERE business_id = $1 AND is_available = TRUE LIMIT 1`,
      [businessId],
    );
    expect(menuRow).toBeTruthy();
    menuItemId = menuRow!.id;
  }, 30_000);

  beforeEach(async () => {
    globalThis.fetch = originalFetch;
    process.env.ENABLE_DEMO_DATA = 'true';
    delete process.env.DISPATCH_OUT_OF_TOWN_TESTING;
    delete process.env.DISPATCH_MAX_RADIUS_KM;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_JWT_SECRET;

    const db = getDb();
    // Keep non-demo seeded data clean; wipe transient non-demo riders/offers/cycles created per test
    await db.execute("UPDATE rider_profiles SET availability_status = 'OFFLINE', operational_state = 'OFFLINE' WHERE is_demo = TRUE");
    await db.execute("DELETE FROM delivery_offers");
    await db.execute("DELETE FROM dispatch_audit_events");
    await db.execute("DELETE FROM dispatch_cycles");
    await db.execute("DELETE FROM delivery_requests");
    await db.execute("DELETE FROM order_status_history WHERE order_id IN (SELECT id FROM orders WHERE is_demo = FALSE)");
    await db.execute("DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE is_demo = FALSE)");
    await db.execute("DELETE FROM payments WHERE order_id IN (SELECT id FROM orders WHERE is_demo = FALSE)");
    await db.execute("DELETE FROM orders WHERE is_demo = FALSE");
    await db.execute("DELETE FROM rider_location_history WHERE rider_id IN (SELECT id FROM rider_profiles WHERE is_demo = FALSE)");
    await db.execute("DELETE FROM rider_latest_location WHERE rider_id IN (SELECT id FROM rider_profiles WHERE is_demo = FALSE)");
    await db.execute("DELETE FROM rider_verification_documents WHERE rider_id IN (SELECT id FROM rider_profiles WHERE is_demo = FALSE)");
    await db.execute("DELETE FROM rider_profiles WHERE is_demo = FALSE");
    await db.execute("DELETE FROM users WHERE role = 'RIDER' AND is_demo = FALSE");
  });

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    if (prevDemo !== undefined) process.env.ENABLE_DEMO_DATA = prevDemo;
    else delete process.env.ENABLE_DEMO_DATA;
    if (prevOutOfTown !== undefined) process.env.DISPATCH_OUT_OF_TOWN_TESTING = prevOutOfTown;
    else delete process.env.DISPATCH_OUT_OF_TOWN_TESTING;
    if (prevRadiusKm !== undefined) process.env.DISPATCH_MAX_RADIUS_KM = prevRadiusKm;
    else delete process.env.DISPATCH_MAX_RADIUS_KM;
    if (prevSupaUrl !== undefined) process.env.SUPABASE_URL = prevSupaUrl;
    else delete process.env.SUPABASE_URL;
    if (prevSupaKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevSupaKey;
    else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (prevSupaAnon !== undefined) process.env.SUPABASE_ANON_KEY = prevSupaAnon;
    else delete process.env.SUPABASE_ANON_KEY;
    if (prevSupaJwt !== undefined) process.env.SUPABASE_JWT_SECRET = prevSupaJwt;
    else delete process.env.SUPABASE_JWT_SECRET;

    await new Promise<void>((resolve) => {
      if (server) server.close(() => resolve());
      else resolve();
    });
    await closeDb();
  });

  it('Primary Controlled E2E: Akure rider (7.28276, 5.15152) receives manual Admin dispatch post-commit WS broadcast + REST retrieval + completes full delivery', async () => {
    process.env.DISPATCH_OUT_OF_TOWN_TESTING = 'true';
    process.env.DISPATCH_MAX_RADIUS_KM = '20000';
    process.env.SUPABASE_URL = 'https://mock-supabase.local';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
    process.env.SUPABASE_ANON_KEY = 'mock-anon-key';
    process.env.SUPABASE_JWT_SECRET = 'mock-supabase-jwt-secret-at-least-32-chars';

    const ayo = await registerRider(adminToken, {
      email: 'ayo.akure@nitosi.ng',
      fullName: 'Ayo Mide',
      phone: '+234 803 777 1001',
      plate: 'OSG-AYO-1',
    });

    // Rider goes online with exact Akure GPS
    const goOnline = await api('/api/rider/availability/online', {
      method: 'POST',
      token: ayo.token,
      body: { locationPermissionGranted: true, ...AKURE_GPS },
    });
    expect(goOnline.status).toBe(200);

    // Issue realtime token and confirm channel name
    const rtTok = await api<{ mode: string; channel: string }>('/api/rider/realtime/token', {
      method: 'POST',
      token: ayo.token,
    });
    expect(rtTok.status).toBe(200);
    expect(rtTok.data.mode).toBe('supabase');
    expect(rtTok.data.channel).toBe(`rider:${ayo.riderId}`);

    // Create customer order -> pay -> merchant marks READY (initial auto-wave ran, let's replace/clear cycle so we test clean manual dispatch)
    const { orderId, orderNumber } = await createPaidReadyOrder(customerToken, merchantToken, businessId, menuItemId);
    await getDb().execute('DELETE FROM delivery_offers WHERE order_id = $1', [orderId]);
    await getDb().execute("UPDATE rider_profiles SET operational_state = 'ONLINE_AVAILABLE' WHERE id = $1", [ayo.riderId]);

    // Check Admin overview sees order ready & Ayo Mide eligible out-of-town
    const ov = await api<{
      riders: Array<{ id: string; dispatchEligibility?: { eligible: boolean; testingModeApplied: boolean } }>;
      orders: Array<{ id: string; status: string; paymentStatus: string; pendingOffersCount?: number }>;
    }>('/api/admin/dispatch/overview', { token: adminToken });
    expect(ov.status).toBe(200);
    const ayoOv = ov.data.riders.find((r) => r.id === ayo.riderId);
    expect(ayoOv?.dispatchEligibility?.eligible).toBe(true);
    expect(ayoOv?.dispatchEligibility?.testingModeApplied).toBe(true);
    const ordOv = ov.data.orders.find((o) => o.id === orderId);
    expect(ordOv?.status).toBe('READY');
    expect(ordOv?.pendingOffersCount).toBe(0);

    // Spy on outbound Supabase broadcast to verify post-commit visibility
    const capturedBroadcasts: Array<{ topic: string; event: string; payload: Record<string, unknown>; rowWasCommittedInDb: boolean }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://mock-supabase.local/realtime/v1/api/broadcast') {
        const parsed = JSON.parse(String(init?.body || '{}')) as {
          messages: Array<{ topic: string; event: string; payload: Record<string, unknown> }>;
        };
        for (const m of parsed.messages) {
          const envelopeData = (m.payload?.data ?? m.payload ?? {}) as { offer?: { id?: string } };
          const offerPayload = envelopeData.offer ?? {};
          let rowWasCommittedInDb = false;
          if (offerPayload.id) {
            const dbRow = await getDb().queryOne<{ id: string; status: string }>(
              'SELECT id, status FROM delivery_offers WHERE id = $1',
              [offerPayload.id],
            );
            rowWasCommittedInDb = dbRow?.status === 'PENDING';
          }
          capturedBroadcasts.push({
            topic: m.topic,
            event: m.event,
            payload: m.payload,
            rowWasCommittedInDb,
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 202, headers: { 'content-type': 'application/json' } });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    // Admin performs Manual Dispatch to Ayo Mide
    const manualRes = await api<DispatchExecutionResult>(`/api/admin/dispatch/orders/${orderId}/dispatch-rider`, {
      method: 'POST',
      token: adminToken,
      body: { riderId: ayo.riderId },
    });
    expect(manualRes.status).toBe(201);
    expect(manualRes.data.dispatched).toBe(true);
    expect(manualRes.data.offersCreatedCount).toBe(1);
    expect(manualRes.data.offersCreated[0].dispatchSource).toBe('MANUAL_ADMIN');
    expect(manualRes.data.realtimePublishedCount).toBe(1);
    expect(manualRes.data.realtimeFailedCount).toBe(0);

    const offerId = manualRes.data.offersCreated[0].id;

    // Verify DB persistence strictly
    const dbOffer = await getDb().queryOne<{
      id: string;
      order_id: string;
      rider_id: string;
      status: string;
      dispatch_source: string;
      dispatched_by_admin_id: string;
    }>('SELECT id, order_id, rider_id, status, dispatch_source, dispatched_by_admin_id FROM delivery_offers WHERE id = $1', [
      offerId,
    ]);
    expect(dbOffer).toEqual({
      id: offerId,
      order_id: orderId,
      rider_id: ayo.riderId,
      status: 'PENDING',
      dispatch_source: 'MANUAL_ADMIN',
      dispatched_by_admin_id: adminUserId,
    });

    // Verify Realtime broadcast happened STRICTLY AFTER DB commit on rider:{riderId}
    const offerBroadcast = capturedBroadcasts.find((b) => b.event === 'offer:received');
    expect(offerBroadcast).toBeDefined();
    expect(offerBroadcast!.topic).toBe(`rider:${ayo.riderId}`);
    expect(offerBroadcast!.rowWasCommittedInDb).toBe(true);
    const broadcastOffer = ((offerBroadcast!.payload.data ?? offerBroadcast!.payload) as { offer?: DeliveryOfferRecord })?.offer;
    expect(broadcastOffer?.id).toBe(offerId);

    // Verify all 3 Rider REST endpoints return the exact offer
    const [meRes, jobsRes, offersRes] = await Promise.all([
      api<{ pendingOffers: DeliveryOfferRecord[] }>('/api/rider/me', { token: ayo.token }),
      api<{ offers: DeliveryOfferRecord[] }>('/api/rider/jobs', { token: ayo.token }),
      api<{ offers: DeliveryOfferRecord[] }>('/api/rider/offers', { token: ayo.token }),
    ]);
    expect(meRes.status).toBe(200);
    expect(meRes.data.pendingOffers.map((o) => o.id)).toEqual([offerId]);
    expect(jobsRes.data.offers.map((o) => o.id)).toEqual([offerId]);
    expect(offersRes.data.offers.map((o) => o.id)).toEqual([offerId]);
    expect(meRes.data.pendingOffers[0].dispatchSource).toBe('MANUAL_ADMIN');
    expect(meRes.data.pendingOffers[0].orderNumber).toBe(orderNumber);

    // Rider accepts and completes full delivery lifecycle
    const acc = await api<{ deliveryId: string }>(`/api/rider/offers/${offerId}/accept`, {
      method: 'POST',
      token: ayo.token,
    });
    expect(acc.status).toBe(200);
    const deliveryId = acc.data.deliveryId;

    await api(`/api/rider/delivery/${deliveryId}/arrived-pickup`, {
      method: 'POST',
      token: ayo.token,
      body: AKURE_GPS,
    }).then((r) => expect(r.status).toBe(200));

    await api(`/api/rider/delivery/${deliveryId}/picked-up`, {
      method: 'POST',
      token: ayo.token,
      body: { proofNote: 'Collected from kitchen' },
    }).then((r) => expect(r.status).toBe(200));

    await api(`/api/rider/delivery/${deliveryId}/arrived-dropoff`, {
      method: 'POST',
      token: ayo.token,
      body: {},
    }).then((r) => expect(r.status).toBe(200));

    await api(`/api/rider/delivery/${deliveryId}/complete`, {
      method: 'POST',
      token: ayo.token,
      body: { proofNote: 'Delivered to customer' },
    }).then((r) => expect(r.status).toBe(200));

    // Verify rider returned to ONLINE_AVAILABLE and customer order is DELIVERED
    const meAfter = await api<{
      rider: { availabilityStatus: string; operationalState: string };
      activeDelivery: unknown;
      pendingOffers: unknown[];
    }>('/api/rider/me', { token: ayo.token });
    expect(meAfter.data.rider.availabilityStatus).toBe('ONLINE');
    expect(meAfter.data.rider.operationalState).toBe('ONLINE_AVAILABLE');
    expect(meAfter.data.activeDelivery).toBeNull();
    expect(meAfter.data.pendingOffers).toHaveLength(0);

    const custOrders = await api<{ orders: Array<{ id: string; status: string }> }>('/api/orders/mine', {
      token: customerToken,
    });
    expect(custOrders.status).toBe(200);
    expect(custOrders.data.orders.find((o) => o.id === orderId)?.status).toBe('DELIVERED');

    const tracking = await api<{ orderStatus: string; deliveryStatus: string }>(
      `/api/orders/${orderId}/tracking`,
      { token: customerToken },
    );
    expect(tracking.status).toBe(200);
    expect(tracking.data.orderStatus).toBe('DELIVERED');
    expect(tracking.data.deliveryStatus).toBe('DELIVERED');
  });

  it('Regression 1-6: Eligibility matrix (single rider, out-of-town enabled vs disabled, OFFLINE, unverified, active delivery lock)', async () => {
    const r1 = await registerRider(adminToken, {
      email: 'eligible.osogbo@nitosi.ng',
      fullName: 'Eligible Rider',
      phone: '+234 803 111 0001',
      plate: 'OSG-EL-1',
    });
    const rUnverified = await registerRider(adminToken, {
      email: 'unverified@nitosi.ng',
      fullName: 'Unverified Rider',
      phone: '+234 803 111 0002',
      plate: 'OSG-UV-1',
      approve: false,
    });
    const rOffline = await registerRider(adminToken, {
      email: 'offline@nitosi.ng',
      fullName: 'Offline Rider',
      phone: '+234 803 111 0003',
      plate: 'OSG-OF-1',
    });

    await api('/api/rider/availability/online', {
      method: 'POST',
      token: r1.token,
      body: { locationPermissionGranted: true, ...AKURE_GPS },
    });

    const { orderId } = await createPaidReadyOrder(customerToken, merchantToken, businessId, menuItemId);

    // Case 3: Out-of-town DISABLED -> Akure (~85.4 km) rejected (> 10 km)
    const disabledTrigger = await api<DispatchExecutionResult>(`/api/admin/dispatch/orders/${orderId}/trigger`, {
      method: 'POST',
      token: adminToken,
    });
    expect(disabledTrigger.status).toBe(200);
    expect(disabledTrigger.data.dispatched).toBe(false);
    expect(disabledTrigger.data.offersCreatedCount).toBe(0);

    const disabledManual = await api<{ error: { message: string } }>(
      `/api/admin/dispatch/orders/${orderId}/dispatch-rider`,
      { method: 'POST', token: adminToken, body: { riderId: r1.riderId } },
    );
    expect(disabledManual.status).toBe(409);
    expect(disabledManual.data.error.message).toMatch(/10\s*km|radius/i);

    // Case 4 & 5: Offline and unverified riders rejected with 409
    const offlineManual = await api(`/api/admin/dispatch/orders/${orderId}/dispatch-rider`, {
      method: 'POST',
      token: adminToken,
      body: { riderId: rOffline.riderId },
    });
    expect(offlineManual.status).toBe(409);

    const unverifiedManual = await api(`/api/admin/dispatch/orders/${orderId}/dispatch-rider`, {
      method: 'POST',
      token: adminToken,
      body: { riderId: rUnverified.riderId },
    });
    expect(unverifiedManual.status).toBe(409);

    // Case 2: Out-of-town ENABLED via DISPATCH_MAX_RADIUS_KM=100 alone -> Akure (~85.4 km) eligible
    process.env.DISPATCH_MAX_RADIUS_KM = '100';
    const radiusManual = await api<DispatchExecutionResult>(
      `/api/admin/dispatch/orders/${orderId}/dispatch-rider`,
      { method: 'POST', token: adminToken, body: { riderId: r1.riderId } },
    );
    expect(radiusManual.status).toBe(201);
    expect(radiusManual.data.dispatched).toBe(true);
    expect(radiusManual.data.offersCreatedCount).toBe(1);

    // Case 6: Rider accepts -> active delivery lock prevents receiving another dispatch
    await api(`/api/rider/offers/${radiusManual.data.offersCreated[0].id}/accept`, {
      method: 'POST',
      token: r1.token,
    }).then((r) => expect(r.status).toBe(200));

    const { orderId: order2Id } = await createPaidReadyOrder(customerToken, merchantToken, businessId, menuItemId);
    const busyManual = await api<{ error: { message: string } }>(
      `/api/admin/dispatch/orders/${order2Id}/dispatch-rider`,
      { method: 'POST', token: adminToken, body: { riderId: r1.riderId } },
    );
    expect(busyManual.status).toBe(409);
    expect(busyManual.data.error.message).toMatch(/active delivery/i);
  });

  it('Regression 7-9: Idempotency (no duplicate pending offers), concurrent manual admin race, and competing riders accept race', async () => {
    const rA = await registerRider(adminToken, {
      email: 'race.a@nitosi.ng',
      fullName: 'Rider Race A',
      phone: '+234 803 222 0001',
      plate: 'OSG-RA-1',
    });
    const rB = await registerRider(adminToken, {
      email: 'race.b@nitosi.ng',
      fullName: 'Rider Race B',
      phone: '+234 803 222 0002',
      plate: 'OSG-RB-1',
    });

    await api('/api/rider/availability/online', {
      method: 'POST',
      token: rA.token,
      body: { locationPermissionGranted: true, ...OSOGBO_GPS },
    });
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: rB.token,
      body: { locationPermissionGranted: true, ...OSOGBO_GPS },
    });

    const { orderId } = await createPaidReadyOrder(customerToken, merchantToken, businessId, menuItemId);
    await getDb().execute('DELETE FROM delivery_offers WHERE order_id = $1', [orderId]);
    await getDb().execute("UPDATE rider_profiles SET operational_state = 'ONLINE_AVAILABLE'");

    // Case 7 & 8: Two concurrent Admin manual dispatches to same rider -> at most 1 PENDING offer in DB
    const [d1, d2] = await Promise.all([
      api<DispatchExecutionResult>(`/api/admin/dispatch/orders/${orderId}/dispatch-rider`, {
        method: 'POST',
        token: adminToken,
        body: { riderId: rA.riderId },
      }),
      api<DispatchExecutionResult>(`/api/admin/dispatch/orders/${orderId}/dispatch-rider`, {
        method: 'POST',
        token: adminToken,
        body: { riderId: rA.riderId },
      }),
    ]);

    const successes = [d1, d2].filter((r) => r.status === 201 || (r.status === 200 && r.data.offersCreatedCount === 1));
    expect(successes.length).toBeGreaterThanOrEqual(1);

    const pendingCountRow = await getDb().queryOne<{ cnt: number }>(
      "SELECT COUNT(*)::int AS cnt FROM delivery_offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING'",
      [orderId, rA.riderId],
    );
    expect(Number(pendingCountRow?.cnt)).toBe(1);

    // Case 8b: Two admins concurrently dispatch the same fresh order to two DIFFERENT riders -> only 1 succeeds, other gets 409
    const { orderId: ordRace2 } = await createPaidReadyOrder(customerToken, merchantToken, businessId, menuItemId);
    await getDb().execute('DELETE FROM delivery_offers WHERE order_id = $1', [ordRace2]);
    await getDb().execute("UPDATE rider_profiles SET operational_state = 'ONLINE_AVAILABLE'");

    const [adminRaceA, adminRaceB] = await Promise.all([
      api<DispatchExecutionResult>(`/api/admin/dispatch/orders/${ordRace2}/dispatch-rider`, {
        method: 'POST',
        token: adminToken,
        body: { riderId: rA.riderId },
      }),
      api<DispatchExecutionResult>(`/api/admin/dispatch/orders/${ordRace2}/dispatch-rider`, {
        method: 'POST',
        token: adminToken,
        body: { riderId: rB.riderId },
      }),
    ]);
    expect([adminRaceA, adminRaceB].filter((r) => r.status === 201)).toHaveLength(1);
    expect([adminRaceA, adminRaceB].filter((r) => r.status === 409)).toHaveLength(1);

    // Case 9: Multi-wave Wave 2 issues offers to both rA and rB -> competing accept race: 1 wins (200), 1 loses (409)
    await getDb().execute('DELETE FROM delivery_offers WHERE order_id = $1', [ordRace2]);
    await getDb().execute("UPDATE rider_profiles SET operational_state = 'ONLINE_AVAILABLE'");
    const wave2 = await dispatchOrderWaveDetailed(ordRace2, { forceWave: 2 });
    expect(wave2.dispatched).toBe(true);
    expect(wave2.offersCreatedCount).toBe(2);

    const offersA = await api<{ offers: DeliveryOfferRecord[] }>('/api/rider/offers', { token: rA.token });
    const offersB = await api<{ offers: DeliveryOfferRecord[] }>('/api/rider/offers', { token: rB.token });
    expect(offersA.data.offers.some((o) => o.orderId === ordRace2)).toBe(true);
    expect(offersB.data.offers.some((o) => o.orderId === ordRace2)).toBe(true);

    const offerAId = offersA.data.offers.find((o) => o.orderId === ordRace2)!.id;
    const offerBId = offersB.data.offers.find((o) => o.orderId === ordRace2)!.id;

    const [accA, accB] = await Promise.all([
      api(`/api/rider/offers/${offerAId}/accept`, { method: 'POST', token: rA.token }),
      api(`/api/rider/offers/${offerBId}/accept`, { method: 'POST', token: rB.token }),
    ]);

    const won = [accA, accB].filter((r) => r.status === 200);
    const lost = [accA, accB].filter((r) => r.status === 409);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
  });

  it('Regression 10-18: Realtime failure resilience, reconnect/reopen restore, expiry, decline, 0-offer honesty, pool isolation & authorization', async () => {
    const rLive = await registerRider(adminToken, {
      email: 'live.pool@nitosi.ng',
      fullName: 'Live Pool Rider',
      phone: '+234 803 333 0001',
      plate: 'OSG-LV-1',
    });
    const rOther = await registerRider(adminToken, {
      email: 'other.live@nitosi.ng',
      fullName: 'Other Rider',
      phone: '+234 803 333 0002',
      plate: 'OSG-LV-2',
    });

    await api('/api/rider/availability/online', {
      method: 'POST',
      token: rLive.token,
      body: { locationPermissionGranted: true, ...OSOGBO_GPS },
    });

    // Case 17: Pool isolation on simulate DEMO vs LIVE
    const simDemo = await api<DispatchExecutionResult & { orderNumber: string }>('/api/admin/dispatch/orders/simulate', {
      method: 'POST',
      token: adminToken,
      body: { category: 'RESTAURANT', deliveryArea: 'Dada Estate', targetPool: 'DEMO' },
    });
    expect(simDemo.status).toBe(201);
    expect(simDemo.data.dispatched).toBe(false);
    expect(simDemo.data.offersCreatedCount).toBe(0);
    expect(simDemo.data.failureReason).toMatch(/Pool mismatch|no eligible/i);

    // And targetPool: 'LIVE' reaches live rider
    const simLive = await api<DispatchExecutionResult & { orderNumber: string }>('/api/admin/dispatch/orders/simulate', {
      method: 'POST',
      token: adminToken,
      body: { category: 'RESTAURANT', deliveryArea: 'Dada Estate', targetPool: 'LIVE' },
    });
    expect(simLive.status).toBe(201);
    expect(simLive.data.dispatched).toBe(true);
    expect(simLive.data.offersCreatedCount).toBe(1);
    const liveOfferId = simLive.data.offersCreated[0].id;

    // Case 18: Authorization & isolation checks
    await api('/api/admin/dispatch/orders/fake/trigger', { method: 'POST', token: rLive.token }).then((r) =>
      expect(r.status).toBe(403),
    );
    await api(`/api/rider/offers/${liveOfferId}/accept`, { method: 'POST', token: rOther.token }).then((r) =>
      expect([403, 404]).toContain(r.status),
    );

    // Case 15: Rider declines offer -> status = DECLINED, rider ONLINE_AVAILABLE
    const declineRes = await api(`/api/rider/offers/${liveOfferId}/decline`, {
      method: 'POST',
      token: rLive.token,
      body: { reason: 'Too far' },
    });
    expect(declineRes.status).toBe(200);

    // Case 11 & 12 & 13: Realtime broadcast fails (HTTP 500), offer STILL persisted & retrievable on login/reopen (/me, /jobs)
    process.env.SUPABASE_URL = 'https://mock-supabase.local';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-key';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/realtime/v1/api/broadcast')) {
        return new Response('Gateway Error', { status: 500 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const { orderId: ordWsFail } = await createPaidReadyOrder(customerToken, merchantToken, businessId, menuItemId);
    await getDb().execute('DELETE FROM delivery_offers WHERE order_id = $1', [ordWsFail]);
    await getDb().execute("UPDATE rider_profiles SET operational_state = 'ONLINE_AVAILABLE' WHERE id = $1", [rLive.riderId]);

    const manualWsFail = await api<DispatchExecutionResult>(
      `/api/admin/dispatch/orders/${ordWsFail}/dispatch-rider`,
      { method: 'POST', token: adminToken, body: { riderId: rLive.riderId } },
    );
    expect(manualWsFail.status).toBe(201);
    expect(manualWsFail.data.dispatched).toBe(true);
    expect(manualWsFail.data.offersCreatedCount).toBe(1);
    expect(manualWsFail.data.realtimePublishedCount).toBe(0);
    expect(manualWsFail.data.realtimeFailedCount).toBe(1);
    expect(manualWsFail.data.warnings.length).toBeGreaterThan(0);

    const persistedOfferId = manualWsFail.data.offersCreated[0].id;
    const reopenMe = await api<{ pendingOffers: DeliveryOfferRecord[] }>('/api/rider/me', { token: rLive.token });
    expect(reopenMe.data.pendingOffers.map((o) => o.id)).toContain(persistedOfferId);

    // Case 14: Expiry -> excluded from /me, accept returns 409/410, expiry job transitions status to EXPIRED
    await getDb().execute("UPDATE delivery_offers SET expires_at = NOW() - INTERVAL '5 minutes' WHERE id = $1", [
      persistedOfferId,
    ]);
    const meExpired = await api<{ pendingOffers: DeliveryOfferRecord[] }>('/api/rider/me', { token: rLive.token });
    expect(meExpired.data.pendingOffers.map((o) => o.id)).not.toContain(persistedOfferId);

    const acceptExpired = await api(`/api/rider/offers/${persistedOfferId}/accept`, {
      method: 'POST',
      token: rLive.token,
    });
    expect([409, 410]).toContain(acceptExpired.status);

    await processExpiredDispatchOffers();
    const expiredRow = await getDb().queryOne<{ status: string }>(
      'SELECT status FROM delivery_offers WHERE id = $1',
      [persistedOfferId],
    );
    expect(expiredRow?.status).toBe('EXPIRED');

    // Case 16: Zero eligible riders when all riders offline -> honest failure, 0 offers persisted
    await api('/api/rider/availability/offline', { method: 'POST', token: rLive.token }).then((r) =>
      expect(r.status).toBe(200),
    );
    const { orderId: ordZero } = await createPaidReadyOrder(customerToken, merchantToken, businessId, menuItemId);
    const zeroWave = await api<DispatchExecutionResult>(`/api/admin/dispatch/orders/${ordZero}/trigger`, {
      method: 'POST',
      token: adminToken,
    });
    expect(zeroWave.status).toBe(200);
    expect(zeroWave.data.dispatched).toBe(false);
    expect(zeroWave.data.offersCreatedCount).toBe(0);
    expect(zeroWave.data.failureReason).toBeTruthy();

    // Case 17b: ENABLE_DEMO_DATA=false blocks simulate endpoint with 403
    process.env.ENABLE_DEMO_DATA = 'false';
    const simBlocked = await api('/api/admin/dispatch/orders/simulate', {
      method: 'POST',
      token: adminToken,
      body: { category: 'RESTAURANT', deliveryArea: 'Dada Estate', targetPool: 'LIVE' },
    });
    expect(simBlocked.status).toBe(403);
  });

  it('Production bug regression: recovers from drifted legacy delivery_offers.assignment_id NOT NULL for both manual admin dispatch & GPS recovery, then accepts delivery', async () => {
    process.env.DISPATCH_OUT_OF_TOWN_TESTING = 'true';
    process.env.DISPATCH_MAX_RADIUS_KM = '20000';
    resetDispatchConstraintsCacheForTest();

    const db = getDb();
    // Simulate drifted production delivery_offers table with legacy `assignment_id TEXT NOT NULL`
    await db.exec('ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS assignment_id TEXT');
    await db.exec('ALTER TABLE delivery_offers ALTER COLUMN assignment_id SET NOT NULL');

    try {
      const ayo = await registerRider(adminToken, {
        email: 'ayo.recovery@nitosi.ng',
        fullName: 'Ayo Recovery',
        phone: '+234 803 888 1001',
        plate: 'OSG-REC-1',
      });

      const goOnline = await api('/api/rider/availability/online', {
        method: 'POST',
        token: ayo.token,
        body: { locationPermissionGranted: true, ...AKURE_GPS },
      });
      expect(goOnline.status).toBe(200);

      // 1. Auto-dispatch when order becomes READY while assignment_id was initially NOT NULL -> self-heals & persists PENDING offer
      const { orderId: ordAuto } = await createPaidReadyOrder(customerToken, merchantToken, businessId, menuItemId);
      const autoOffers = await db.query<{ id: string; rider_id: string; status: string }>(
        "SELECT id, rider_id, status FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING'",
        [ordAuto],
      );
      expect(autoOffers.rows).toHaveLength(1);
      expect(autoOffers.rows[0].rider_id).toBe(ayo.riderId);

      // Verify rider declines auto offer so order escalates, then verify gps_recovery also recovers & dispatches cleanly
      await api(`/api/rider/offers/${autoOffers.rows[0].id}/decline`, {
        method: 'POST',
        token: ayo.token,
        body: { reason: 'Testing GPS recovery flow next' },
      }).then((r) => expect(r.status).toBe(200));

      const escalatedCycle = await db.queryOne<{ status: string }>(
        'SELECT status FROM dispatch_cycles WHERE order_id = $1',
        [ordAuto],
      );
      expect(escalatedCycle?.status).toBe('ESCALATED_TO_OPS');

      // Re-introduce NOT NULL drift + make previous GPS appear stale so GPS update triggers gps_recovery
      resetDispatchConstraintsCacheForTest();
      await db.execute("UPDATE delivery_offers SET assignment_id = COALESCE(assignment_id, 'legacy-' || id)");
      await db.exec('ALTER TABLE delivery_offers ALTER COLUMN assignment_id SET NOT NULL');
      await db.execute(
        "UPDATE rider_latest_location SET received_at = NOW() - INTERVAL '10 minutes' WHERE rider_id = $1",
        [ayo.riderId],
      );

      // Register second eligible rider or allow gps_recovery on another escalated order (since ayo declined ordAuto, create ordGps escalated while ayo was temporarily offline)
      await api('/api/rider/availability/offline', { method: 'POST', token: ayo.token }).then((r) =>
        expect(r.status).toBe(200),
      );
      const { orderId: ordGps } = await createPaidReadyOrder(customerToken, merchantToken, businessId, menuItemId);
      const gpsCycle = await db.queryOne<{ status: string }>(
        'SELECT status FROM dispatch_cycles WHERE order_id = $1',
        [ordGps],
      );
      expect(gpsCycle?.status).toBe('ESCALATED_TO_OPS');

      // Mark rider online with stale location, then send fresh GPS to trigger gps_recovery while assignment_id is NOT NULL
      await db.execute(
        "UPDATE rider_profiles SET availability_status = 'ONLINE', operational_state = 'ONLINE_AVAILABLE' WHERE id = $1",
        [ayo.riderId],
      );
      await db.execute(
        "UPDATE rider_latest_location SET received_at = NOW() - INTERVAL '10 minutes' WHERE rider_id = $1",
        [ayo.riderId],
      );
      const gpsRes = await api<{ accepted: boolean }>('/api/rider/location', {
        method: 'POST',
        token: ayo.token,
        body: { latitude: AKURE_GPS.latitude + 0.0005, longitude: AKURE_GPS.longitude, accuracyMeters: 5 },
      });
      expect(gpsRes.status).toBe(200);
      expect(gpsRes.data.accepted).toBe(true);

      const gpsOffers = await db.query<{ id: string; dispatch_source: string; status: string }>(
        "SELECT id, dispatch_source, status FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING'",
        [ordGps],
      );
      expect(gpsOffers.rows).toHaveLength(1);
      expect(gpsOffers.rows[0].dispatch_source).toBe('RECOVERY_RETRY');
      await db.execute("UPDATE delivery_offers SET status = 'CANCELLED' WHERE id = $1", [gpsOffers.rows[0].id]);

      // 2. Re-introduce NOT NULL drift to verify manual admin dispatch ALSO recovers cleanly on demand
      resetDispatchConstraintsCacheForTest();
      await db.execute("UPDATE delivery_offers SET assignment_id = COALESCE(assignment_id, 'legacy-' || id)");
      await db.exec('ALTER TABLE delivery_offers ALTER COLUMN assignment_id SET NOT NULL');

      const { orderId: ordManual } = await createPaidReadyOrder(customerToken, merchantToken, businessId, menuItemId);
      await db.execute('DELETE FROM delivery_offers WHERE order_id = $1', [ordManual]);
      await db.execute("UPDATE rider_profiles SET operational_state = 'ONLINE_AVAILABLE' WHERE id = $1", [ayo.riderId]);

      const manualRes = await api<DispatchExecutionResult>(
        `/api/admin/dispatch/orders/${ordManual}/dispatch-rider`,
        { method: 'POST', token: adminToken, body: { riderId: ayo.riderId } },
      );
      expect(manualRes.status).toBe(201);
      expect(manualRes.data.dispatched).toBe(true);
      expect(manualRes.data.offersCreatedCount).toBe(1);
      const manualOfferId = manualRes.data.offersCreated[0].id;

      // 3. Rider accepts manual offer -> delivery_requests row created atomically
      const acceptRes = await api<{ deliveryId: string }>(`/api/rider/offers/${manualOfferId}/accept`, {
        method: 'POST',
        token: ayo.token,
      });
      expect(acceptRes.status).toBe(200);
      const deliveryRow = await db.queryOne<{ id: string; rider_id: string; status: string }>(
        'SELECT id, rider_id, status FROM delivery_requests WHERE order_id = $1',
        [ordManual],
      );
      expect(deliveryRow).toEqual({
        id: acceptRes.data.deliveryId,
        rider_id: ayo.riderId,
        status: 'ASSIGNED',
      });
    } finally {
      await db.exec('ALTER TABLE delivery_offers DROP COLUMN IF EXISTS assignment_id').catch(() => {});
      resetDispatchConstraintsCacheForTest();
    }
  });

  it('Atomicity & Diagnostics: non-recoverable delivery_offers failure rolls back dispatch_cycles, returns DATABASE_CONSTRAINT_ERROR, and emits no realtime broadcast', async () => {
    process.env.DISPATCH_OUT_OF_TOWN_TESTING = 'true';
    process.env.DISPATCH_MAX_RADIUS_KM = '20000';
    process.env.SUPABASE_URL = 'https://mock-supabase.local';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-key';

    const db = getDb();
    const rider = await registerRider(adminToken, {
      email: 'rollback.rider@nitosi.ng',
      fullName: 'Rollback Rider',
      phone: '+234 803 999 1001',
      plate: 'OSG-RBK-1',
    });
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: rider.token,
      body: { locationPermissionGranted: true, ...AKURE_GPS },
    });

    const { orderId } = await createPaidReadyOrder(customerToken, merchantToken, businessId, menuItemId);
    await db.execute('DELETE FROM delivery_offers WHERE order_id = $1', [orderId]);
    await db.execute('DELETE FROM dispatch_audit_events WHERE order_id = $1', [orderId]);
    await db.execute('DELETE FROM dispatch_cycles WHERE order_id = $1', [orderId]);
    await db.execute("UPDATE rider_profiles SET operational_state = 'ONLINE_AVAILABLE' WHERE id = $1", [rider.riderId]);

    const broadcasts: Array<{ event: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/realtime/v1/api/broadcast')) {
        const parsed = JSON.parse(String(init?.body || '{}')) as { messages: Array<{ event: string }> };
        broadcasts.push(...parsed.messages);
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    // Install a non-recoverable trigger (PG 23502 on canonical column `order_id`) to test clean rollback
    await db.exec(`
      CREATE OR REPLACE FUNCTION test_fail_offer_insert() RETURNS TRIGGER AS $$
      BEGIN
        RAISE EXCEPTION 'null value in column "order_id" of relation "delivery_offers" violates not-null constraint'
          USING ERRCODE = '23502', TABLE = 'delivery_offers', COLUMN = 'order_id';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_test_fail_offer_insert
        BEFORE INSERT ON delivery_offers
        FOR EACH ROW EXECUTE FUNCTION test_fail_offer_insert();
    `);

    try {
      // Auto dispatch fails cleanly without leaving an orphaned dispatch_cycles row
      await expect(dispatchOrderWaveDetailed(orderId)).rejects.toThrow();
      const orphanedCycle = await db.queryOne('SELECT id FROM dispatch_cycles WHERE order_id = $1', [orderId]);
      expect(orphanedCycle).toBeUndefined();
      expect(broadcasts).toHaveLength(0);

      // Manual dispatch returns structured 400 DATABASE_CONSTRAINT_ERROR and leaves zero partial rows
      const manualFail = await api<{
        error: { code: string; details?: { dbCode?: string; table?: string; column?: string } };
      }>(`/api/admin/dispatch/orders/${orderId}/dispatch-rider`, {
        method: 'POST',
        token: adminToken,
        body: { riderId: rider.riderId },
      });
      expect(manualFail.status).toBe(400);
      expect(manualFail.data.error.code).toBe('DATABASE_CONSTRAINT_ERROR');
      expect(manualFail.data.error.details?.dbCode).toBe('23502');
      expect(broadcasts).toHaveLength(0);
      expect(await db.queryOne('SELECT id FROM delivery_offers WHERE order_id = $1', [orderId])).toBeUndefined();
      expect(await db.queryOne('SELECT id FROM dispatch_cycles WHERE order_id = $1', [orderId])).toBeUndefined();
    } finally {
      await db.exec('DROP TRIGGER IF EXISTS trg_test_fail_offer_insert ON delivery_offers');
      await db.exec('DROP FUNCTION IF EXISTS test_fail_offer_insert()');
    }
  });
});
