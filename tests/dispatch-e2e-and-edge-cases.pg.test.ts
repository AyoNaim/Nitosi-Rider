import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type http from 'node:http';
import crypto from 'node:crypto';
import { createApiApp } from '../src/server/app';
import { closeDb, getDb, setTestDb } from '../src/server/db/client';
import { createLocalDevPgExecutor } from '../src/server/db/localDevPg';
import { runMigrations } from '../src/server/db/migrations';
import { seedInitialData } from '../src/server/db/seed';
import { dispatchOrderWave, processExpiredDispatchOffers } from '../src/server/services/dispatchService';
import { hydrateOrders } from '../src/server/services/orderService';
import { fetchRiderMeForTest, installTestOtpCapture, verifyTestEmailOtp } from './helpers/otpTestHelper';

const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// Out-of-town test coordinates (Lagos ~190 km away, Abuja ~390 km away, London ~5000 km away)
const OSOGBO_COORDS = { latitude: 7.7725, longitude: 4.552, accuracyMeters: 12 };
const LAGOS_COORDS = { latitude: 6.5244, longitude: 3.3792, accuracyMeters: 14 };
const LONDON_COORDS = { latitude: 51.5074, longitude: -0.1278, accuracyMeters: 15 };

let server: http.Server;
let baseUrl = '';
const originalFetch = globalThis.fetch;

async function api<T = unknown>(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T; headers: Headers }> {
  const headers: Record<string, string> = {
    ...(options.headers || {}),
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    if (Buffer.isBuffer(options.body)) {
      body = new Uint8Array(options.body);
    } else if (typeof options.body === 'string') {
      body = options.body;
    } else {
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      body = JSON.stringify(options.body);
    }
  }

  const res = await originalFetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body,
  });

  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? ((await res.json()) as T) : ((await res.text()) as unknown as T);
  return { status: res.status, data, headers: res.headers };
}

async function login(email: string, password: string): Promise<{ token: string; user: { id: string; role: string } }> {
  const res = await api<{ token: string; user: { id: string; role: string } }>('/api/auth/login', {
    method: 'POST',
    body: { email, password },
  });
  expect(res.status).toBe(200);
  return res.data;
}

async function registerAndApproveRider(
  adminToken: string,
  opts: { email: string; fullName: string; phone: string; plate: string },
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
        residentialAddress: '10 Test Road, Osogbo',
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

  const upload = await api('/api/rider/verification/vehicle-photo', {
    method: 'POST',
    token,
    body: { imageBase64: VALID_PNG_BASE64, mimeType: 'image/png', filename: 'bike.png' },
  });
  expect(upload.status).toBe(201);

  const submit = await api('/api/rider/verification/submit', {
    method: 'POST',
    token,
  });
  expect(submit.status).toBe(200);

  const approve = await api(`/api/admin/riders/${riderId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { decision: 'APPROVED', reason: 'Verified test rider' },
  });
  expect(approve.status).toBe(200);

  return { token, riderId, userId };
}

async function createPaidReadyRestaurantOrder(
  customerToken: string,
  merchantToken: string,
  businessId: string,
  menuItemId: string,
): Promise<{ orderId: string; orderNumber: string }> {
  const createRes = await api<{ order: { id: string; orderNumber: string; totalKobo: number } }>('/api/orders', {
    method: 'POST',
    token: customerToken,
    body: {
      businessId,
      fulfilmentMethod: 'DELIVERY',
      deliveryArea: 'Dada Estate',
      deliveryAddress: '12 Testing Lane, Dada Estate, Osogbo',
      deliveryInstructions: 'Call on arrival',
      paymentProvider: 'PAYSTACK',
      items: [{ menuItemId, quantity: 1 }],
    },
  });
  expect(createRes.status).toBe(201);
  const { id: orderId, orderNumber } = createRes.data.order;

  const initPay = await api<{
    provider: 'FLUTTERWAVE' | 'PAYSTACK';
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

  const acceptRes = await api(`/api/merchant/orders/${orderId}/status`, {
    method: 'POST',
    token: merchantToken,
    body: { nextStatus: 'ACCEPTED', note: 'Kitchen accepted order' },
  });
  expect(acceptRes.status).toBe(200);

  const prepRes = await api(`/api/merchant/orders/${orderId}/status`, {
    method: 'POST',
    token: merchantToken,
    body: { nextStatus: 'PREPARING', note: 'Kitchen preparing order' },
  });
  expect(prepRes.status).toBe(200);

  const readyRes = await api(`/api/merchant/orders/${orderId}/status`, {
    method: 'POST',
    token: merchantToken,
    body: { nextStatus: 'READY', note: 'Food packed and ready for rider pickup' },
  });
  expect(readyRes.status).toBe(200);

  return { orderId, orderNumber };
}

describe('Nítòsí End-to-End Delivery Dispatch & 12 Edge-Case Verification Suite', () => {
  let adminToken = '';
  let customerToken = '';
  let merchantToken = '';
  let restaurantBusinessId = '';
  let restaurantMenuItemId = '';
  let primaryRider: { token: string; riderId: string; userId: string };
  let secondRider: { token: string; riderId: string; userId: string };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.APP_ENVIRONMENT = 'development';
    process.env.ENABLE_DEMO_DATA = 'true';
    process.env.NITOSI_SESSION_SECRET = 'test-session-secret-for-dispatch-e2e-suite-2026';
    delete process.env.DISPATCH_OUT_OF_TOWN_TESTING;
    delete process.env.DISPATCH_MAX_RADIUS_KM;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SUPABASE_JWT_SECRET;

    const executor = await createLocalDevPgExecutor();
    setTestDb(executor);
    await runMigrations();
    await seedInitialData(executor);

    const app = createApiApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr !== 'string') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    const adminClaim = await api<{ token: string }>('/api/auth/admin/claim', {
      method: 'POST',
      body: {
        email: 'ops.e2e@nitosi.ng',
        fullName: 'Ops Dispatch Lead',
        password: 'OpsSecurePassword2026!',
      },
    });
    expect(adminClaim.status).toBe(200);
    adminToken = adminClaim.data.token;

    customerToken = (await login('ada.customer@nitosi.ng', 'CustomerDemo2026!')).token;
    merchantToken = (await login('kitchen@oriolokun.ng', 'MerchantDemo2026!')).token;

    // Put seeded demo riders offline so sole-rider and 2-rider competition tests are isolated & deterministic
    const db = getDb();
    await db.execute(`UPDATE rider_profiles SET availability_status = 'OFFLINE', operational_state = 'OFFLINE' WHERE is_demo = TRUE`);

    const bizRow = await db.queryOne<{ id: string }>(
      `SELECT b.id FROM businesses b
       JOIN organisations o ON o.id = b.organisation_id
       WHERE o.slug = 'ori-olokun-org' LIMIT 1`,
    );
    expect(bizRow).toBeTruthy();
    restaurantBusinessId = bizRow!.id;

    const menuRow = await db.queryOne<{ id: string }>(
      `SELECT id FROM menu_items WHERE business_id = $1 AND is_available = TRUE LIMIT 1`,
      [restaurantBusinessId],
    );
    expect(menuRow).toBeTruthy();
    restaurantMenuItemId = menuRow!.id;

    primaryRider = await registerAndApproveRider(adminToken, {
      email: 'e2e.rider1@nitosi.ng',
      fullName: 'Ayo Sole Rider',
      phone: '+234 803 900 1001',
      plate: 'OSG-101-ZZ',
    });

    secondRider = await registerAndApproveRider(adminToken, {
      email: 'e2e.rider2@nitosi.ng',
      fullName: 'Tolu Second Rider',
      phone: '+234 803 900 1002',
      plate: 'OSG-102-ZZ',
    });
  }, 45_000);

  beforeEach(async () => {
    delete process.env.DISPATCH_OUT_OF_TOWN_TESTING;
    delete process.env.DISPATCH_MAX_RADIUS_KM;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SUPABASE_JWT_SECRET;
    globalThis.fetch = originalFetch;

    // Reset test DB dispatch / availability state cleanly between test cases
    const db = getDb();
    await db.execute(`DELETE FROM delivery_offers`);
    await db.execute(`DELETE FROM dispatch_audit_events`);
    await db.execute(`DELETE FROM dispatch_cycles`);
    await db.execute(
      `UPDATE delivery_requests SET status = 'DELIVERED', rider_id = NULL WHERE rider_id IN ($1, $2) AND status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')`,
      [primaryRider.riderId, secondRider.riderId],
    );
    await api('/api/rider/availability/offline', { method: 'POST', token: primaryRider.token }).catch(() => {});
    await api('/api/rider/availability/offline', { method: 'POST', token: secondRider.token }).catch(() => {});
  });

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => {
      if (server) server.close(() => resolve());
      else resolve();
    });
    await closeDb();
  });

  it('Reproduces & verifies Issue A end-to-end: sole out-of-town rider receives job, accepts, delivers, and becomes available again', async () => {
    process.env.DISPATCH_OUT_OF_TOWN_TESTING = 'true';
    process.env.DISPATCH_MAX_RADIUS_KM = '20000';

    // Capture Supabase Broadcast REST calls cleanly
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_ANON_KEY = 'anon-key-test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key-test';
    process.env.SUPABASE_JWT_SECRET = 'jwt-secret-test-min-32-chars-long-value';

    const broadcastCalls: Array<{ topic: string; event: string; payload: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://example.supabase.co/realtime/v1/api/broadcast')) {
        const parsed = JSON.parse(String(init?.body || '{}')) as {
          messages?: Array<{ topic: string; event: string; payload: unknown }>;
        };
        if (parsed.messages) broadcastCalls.push(...parsed.messages);
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    // Rider logs in, checks realtime token, goes online from London (~5000 km outside Osogbo)
    const rtToken = await api<{ mode: string; channel: string; accessToken?: string }>('/api/rider/realtime/token', {
      method: 'POST',
      token: primaryRider.token,
    });
    expect(rtToken.status).toBe(200);
    expect(rtToken.data.mode).toBe('supabase');
    expect(rtToken.data.channel).toBe(`rider:${primaryRider.riderId}`);
    expect(rtToken.data.accessToken).toBeTruthy();

    const onlineRes = await api('/api/rider/availability/online', {
      method: 'POST',
      token: primaryRider.token,
      body: { locationPermissionGranted: true, ...LONDON_COORDS },
    });
    expect(onlineRes.status).toBe(200);

    // Admin overview & dispatch agree on out-of-town testing eligibility + honest Osogbo distance
    const overview = await api<{
      dispatchConfig: { testingModeActive: boolean; outOfTownTestingEnabled: boolean; maxRadiusKm: number };
      riders: Array<{
        id: string;
        dispatchEligibility?: {
          eligible: boolean;
          statusLabel: string;
          outsideDefaultOsogboRadius: boolean;
          distanceFromOsogboMeters: number | null;
          testingModeApplied: boolean;
        };
      }>;
    }>('/api/admin/dispatch/overview', { token: adminToken });
    expect(overview.status).toBe(200);
    expect(overview.data.dispatchConfig.testingModeActive).toBe(true);
    expect(overview.data.dispatchConfig.outOfTownTestingEnabled).toBe(true);

    const adminSoleRider = overview.data.riders.find((r) => r.id === primaryRider.riderId);
    expect(adminSoleRider?.dispatchEligibility?.eligible).toBe(true);
    expect(adminSoleRider?.dispatchEligibility?.statusLabel).toBe('ELIGIBLE (OUT-OF-TOWN TESTING)');
    expect(adminSoleRider?.dispatchEligibility?.outsideDefaultOsogboRadius).toBe(true);
    expect(adminSoleRider?.dispatchEligibility?.testingModeApplied).toBe(true);
    expect((adminSoleRider?.dispatchEligibility?.distanceFromOsogboMeters ?? 0) > 4_000_000).toBe(true);

    // Customer places order -> pays -> merchant accepts & marks READY -> dispatch launches automatically
    const { orderId, orderNumber } = await createPaidReadyRestaurantOrder(
      customerToken,
      merchantToken,
      restaurantBusinessId,
      restaurantMenuItemId,
    );

    // DB contains PENDING delivery offer + SEARCHING dispatch cycle
    const db = getDb();
    const offerRow = await db.queryOne<{ id: string; rider_id: string; status: string }>(
      `SELECT id, rider_id, status FROM delivery_offers WHERE order_id = $1`,
      [orderId],
    );
    expect(offerRow).toBeTruthy();
    expect(offerRow!.rider_id).toBe(primaryRider.riderId);
    expect(offerRow!.status).toBe('PENDING');

    // Supabase Realtime Broadcast REST API received `offer:received` for rider's private channel
    const offerPush = broadcastCalls.find(
      (b) => b.topic === `rider:${primaryRider.riderId}` && b.event === 'offer:received',
    );
    expect(offerPush).toBeTruthy();

    // Rider app /me, /jobs, and /offers endpoints ALL return the offer + serverTime
    const meRes = await api<{
      serverTime: string;
      pendingOffers: Array<{ id: string; orderId: string; orderNumber: string; status: string }>;
    }>('/api/rider/me', { token: primaryRider.token });
    expect(meRes.status).toBe(200);
    expect(meRes.data.serverTime).toBeTruthy();
    expect(meRes.data.pendingOffers.some((o) => o.id === offerRow!.id && o.orderNumber === orderNumber)).toBe(true);

    const jobsRes = await api<{ serverTime: string; offers: Array<{ id: string }> }>('/api/rider/jobs', {
      token: primaryRider.token,
    });
    expect(jobsRes.status).toBe(200);
    expect(jobsRes.data.offers.some((o) => o.id === offerRow!.id)).toBe(true);

    // Rider accepts offer -> atomic assignment in delivery_requests -> order hydrates for customer
    const acceptRes = await api<{ deliveryId: string; orderId: string; activeDelivery: { deliveryStatus: string } }>(
      `/api/rider/offers/${offerRow!.id}/accept`,
      { method: 'POST', token: primaryRider.token },
    );
    expect(acceptRes.status).toBe(200);
    const deliveryId = acceptRes.data.deliveryId;

    // Verify hydrateOrders bug fix: partner_id IS NULL + rider_id set still hydrates order.delivery!
    const customerOrdersRes = await api<{
      orders: Array<{ id: string; delivery: { id: string; riderId: string | null; partnerName: string; status: string } | null }>;
    }>('/api/orders/mine', { token: customerToken });
    expect(customerOrdersRes.status).toBe(200);
    const hydratedOrder = customerOrdersRes.data.orders.find((o) => o.id === orderId);
    expect(hydratedOrder?.delivery).toBeTruthy();
    expect(hydratedOrder?.delivery?.riderId).toBe(primaryRider.riderId);
    expect(hydratedOrder?.delivery?.partnerName).toBe('Ayo Sole Rider');
    expect(hydratedOrder?.delivery?.status).toBe('ASSIGNED');

    // Rider progresses full delivery lifecycle -> arrives pickup -> picked up -> arrives dropoff -> completes
    expect((await api(`/api/rider/delivery/${deliveryId}/arrived-pickup`, { method: 'POST', token: primaryRider.token })).status).toBe(200);
    expect((await api(`/api/rider/delivery/${deliveryId}/picked-up`, { method: 'POST', token: primaryRider.token })).status).toBe(200);
    expect((await api(`/api/rider/delivery/${deliveryId}/arrived-dropoff`, { method: 'POST', token: primaryRider.token })).status).toBe(200);
    const completeRes = await api<{ orderId: string }>(`/api/rider/delivery/${deliveryId}/complete`, {
      method: 'POST',
      token: primaryRider.token,
    });
    expect(completeRes.status).toBe(200);

    // Rider is back ONLINE_AVAILABLE and eligible for the next delivery
    const afterCompleteMe = await api<{
      rider: { availabilityStatus: string; operationalState: string; completedDeliveriesCount: number };
      activeDelivery: unknown;
    }>('/api/rider/me', { token: primaryRider.token });
    expect(afterCompleteMe.data.rider.availabilityStatus).toBe('ONLINE');
    expect(afterCompleteMe.data.rider.operationalState).toBe('ONLINE_AVAILABLE');
    expect(afterCompleteMe.data.activeDelivery).toBeNull();
    expect(afterCompleteMe.data.rider.completedDeliveriesCount).toBeGreaterThanOrEqual(1);
  }, 20_000);

  it('Edge Cases 1–3: Inside Osogbo (default 10km) vs Outside Osogbo with Testing Mode enabled vs disabled', async () => {
    // Case 1: Rider physically inside Osogbo with default 10km production settings
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: primaryRider.token,
      body: { locationPermissionGranted: true, ...OSOGBO_COORDS },
    });
    const orderInside = await createPaidReadyRestaurantOrder(
      customerToken,
      merchantToken,
      restaurantBusinessId,
      restaurantMenuItemId,
    );
    const jobsInside = await api<{ offers: Array<{ orderId: string }> }>('/api/rider/jobs', { token: primaryRider.token });
    expect(jobsInside.data.offers.some((o) => o.orderId === orderInside.orderId)).toBe(true);

    // Reset rider availability cleanly
    await api('/api/rider/availability/offline', { method: 'POST', token: primaryRider.token });

    // Case 3: Rider physically in Lagos (~190km) with testing mode DISABLED -> Admin AND Dispatch BOTH mark ineligible
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: primaryRider.token,
      body: { locationPermissionGranted: true, ...LAGOS_COORDS },
    });

    const ovDisabled = await api<{
      dispatchConfig: { testingModeActive: boolean; maxRadiusKm: number };
      riders: Array<{ id: string; dispatchEligibility?: { eligible: boolean; primaryReason: string | null } }>;
    }>('/api/admin/dispatch/overview', { token: adminToken });
    expect(ovDisabled.data.dispatchConfig.testingModeActive).toBe(false);
    expect(ovDisabled.data.dispatchConfig.maxRadiusKm).toBe(10);
    const adminLagosRider = ovDisabled.data.riders.find((r) => r.id === primaryRider.riderId);
    expect(adminLagosRider?.dispatchEligibility?.eligible).toBe(false);
    expect(adminLagosRider?.dispatchEligibility?.primaryReason).toContain('Outside 10km dispatch radius');

    const orderDisabled = await createPaidReadyRestaurantOrder(
      customerToken,
      merchantToken,
      restaurantBusinessId,
      restaurantMenuItemId,
    );
    const jobsDisabled = await api<{ offers: Array<{ orderId: string }> }>('/api/rider/jobs', { token: primaryRider.token });
    expect(jobsDisabled.data.offers.some((o) => o.orderId === orderDisabled.orderId)).toBe(false);

    // Case 2: Enable testing mode -> Admin marks eligible AND re-dispatching the waiting order delivers offer to Lagos rider!
    process.env.DISPATCH_OUT_OF_TOWN_TESTING = 'true';
    const ovEnabled = await api<{
      riders: Array<{ id: string; dispatchEligibility?: { eligible: boolean; testingModeApplied: boolean } }>;
    }>('/api/admin/dispatch/overview', { token: adminToken });
    const adminLagosTesting = ovEnabled.data.riders.find((r) => r.id === primaryRider.riderId);
    expect(adminLagosTesting?.dispatchEligibility?.eligible).toBe(true);
    expect(adminLagosTesting?.dispatchEligibility?.testingModeApplied).toBe(true);

    const triggerRes = await api(`/api/admin/dispatch/orders/${orderDisabled.orderId}/trigger`, {
      method: 'POST',
      token: adminToken,
    });
    expect(triggerRes.status).toBe(200);
    const jobsEnabled = await api<{ offers: Array<{ orderId: string }> }>('/api/rider/jobs', { token: primaryRider.token });
    expect(jobsEnabled.data.offers.some((o) => o.orderId === orderDisabled.orderId)).toBe(true);
  });

  it('Edge Cases 4 & 11: Two eligible riders compete concurrently; loser gets 409 and cancelled offer', async () => {
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: primaryRider.token,
      body: { locationPermissionGranted: true, ...OSOGBO_COORDS },
    });
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: secondRider.token,
      body: { locationPermissionGranted: true, latitude: 7.773, longitude: 4.5525, accuracyMeters: 12 },
    });

    const { orderId } = await createPaidReadyRestaurantOrder(
      customerToken,
      merchantToken,
      restaurantBusinessId,
      restaurantMenuItemId,
    );

    // Ensure both riders hold an offer by advancing to Wave 2 (waveMaxOffers=2) if Wave 1 only targeted 1
    const db = getDb();
    const wave1Offers = await db.query<{ id: string; rider_id: string }>(
      `SELECT id, rider_id FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId],
    );
    expect(wave1Offers.rows.length).toBe(1);
    const firstOffer = wave1Offers.rows[0];
    // Decline Wave 1 -> Wave 2 can select up to 2 riders; or create second offer via expire -> Wave 2 expands
    await db.execute(`UPDATE delivery_offers SET expires_at = NOW() - INTERVAL '5 seconds' WHERE id = $1`, [firstOffer.id]);
    await processExpiredDispatchOffers();

    const wave2Offers = await db.query<{ id: string; rider_id: string }>(
      `SELECT id, rider_id FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId],
    );
    expect(wave2Offers.rows.length).toBe(2);

    const [r1Res, r2Res] = await Promise.all(
      wave2Offers.rows.map((o) =>
        api(`/api/rider/offers/${o.id}/accept`, {
          method: 'POST',
          token: o.rider_id === primaryRider.riderId ? primaryRider.token : secondRider.token,
        }),
      ),
    );
    const statuses = [r1Res.status, r2Res.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    // Strictly 1 delivery_requests row & losing offer CANCELLED
    const drRows = await db.query(`SELECT rider_id FROM delivery_requests WHERE order_id = $1`, [orderId]);
    expect(drRows.rows.length).toBe(1);

    // Repeating accept on losing offer still returns 409
    const loserOffer = r1Res.status === 409 ? wave2Offers.rows[0] : wave2Offers.rows[1];
    const loserRetry = await api(`/api/rider/offers/${loserOffer.id}/accept`, {
      method: 'POST',
      token: loserOffer.rider_id === primaryRider.riderId ? primaryRider.token : secondRider.token,
    });
    expect(loserRetry.status).toBe(409);
  });

  it('Edge Cases 5 & 6: Rider already on active delivery (ON_DELIVERY) and rider going offline during dispatch', async () => {
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: primaryRider.token,
      body: { locationPermissionGranted: true, ...OSOGBO_COORDS },
    });

    // Give primaryRider Order 1 & accept it -> ON_DELIVERY
    const order1 = await createPaidReadyRestaurantOrder(
      customerToken,
      merchantToken,
      restaurantBusinessId,
      restaurantMenuItemId,
    );
    const jobs1 = await api<{ offers: Array<{ id: string }> }>('/api/rider/jobs', { token: primaryRider.token });
    await api(`/api/rider/offers/${jobs1.data.offers[0].id}/accept`, { method: 'POST', token: primaryRider.token });

    // Edge Case 5: Admin and Dispatch BOTH mark primaryRider ineligible while ON_DELIVERY
    const ov = await api<{ riders: Array<{ id: string; dispatchEligibility?: { eligible: boolean; reasons: string[] } }> }>(
      '/api/admin/dispatch/overview',
      { token: adminToken },
    );
    const busyRiderOv = ov.data.riders.find((r) => r.id === primaryRider.riderId);
    expect(busyRiderOv?.dispatchEligibility?.eligible).toBe(false);
    expect(busyRiderOv?.dispatchEligibility?.reasons.some((r) => r.includes('active delivery'))).toBe(true);

    const order2 = await createPaidReadyRestaurantOrder(
      customerToken,
      merchantToken,
      restaurantBusinessId,
      restaurantMenuItemId,
    );
    const jobs2 = await api<{ offers: Array<{ orderId: string }> }>('/api/rider/jobs', { token: primaryRider.token });
    expect(jobs2.data.offers.some((o) => o.orderId === order2.orderId)).toBe(false);

    // Edge Case 6: Second rider goes online, receives offer, then goes OFFLINE -> pending offer is CANCELLED
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: secondRider.token,
      body: { locationPermissionGranted: true, ...OSOGBO_COORDS },
    });
    const jobsR2 = await api<{ offers: Array<{ id: string }> }>('/api/rider/jobs', { token: secondRider.token });
    expect(jobsR2.data.offers.length).toBeGreaterThanOrEqual(1);
    const r2OfferId = jobsR2.data.offers[0].id;

    const offlineRes = await api('/api/rider/availability/offline', { method: 'POST', token: secondRider.token });
    expect(offlineRes.status).toBe(200);

    const acceptAfterOffline = await api(`/api/rider/offers/${r2OfferId}/accept`, {
      method: 'POST',
      token: secondRider.token,
    });
    expect(acceptAfterOffline.status).toBe(409);
  });

  it('Edge Cases 7 & 8: Missed realtime broadcast / reconnect & late app launch recovery, plus broadcast failure handling', async () => {
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_ANON_KEY = 'anon-key-test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key-test';
    process.env.SUPABASE_JWT_SECRET = 'jwt-secret-test-min-32-chars-long-value';

    // Simulate Supabase Realtime REST API returning 500 error (dropped push notification)
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('https://example.supabase.co/')) {
        return new Response('Realtime upstream unavailable', { status: 500 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    await api('/api/rider/availability/online', {
      method: 'POST',
      token: primaryRider.token,
      body: { locationPermissionGranted: true, ...OSOGBO_COORDS },
    });

    const { orderId } = await createPaidReadyRestaurantOrder(
      customerToken,
      merchantToken,
      restaurantBusinessId,
      restaurantMenuItemId,
    );

    // Even though Supabase Broadcast failed HTTP 500, offer is persisted & recovered on rider app reconnect / open
    const recoverMe = await api<{
      serverTime: string;
      pendingOffers: Array<{ id: string; orderId: string }>;
    }>('/api/rider/me', { token: primaryRider.token });
    expect(recoverMe.status).toBe(200);
    expect(recoverMe.data.serverTime).toBeTruthy();
    expect(recoverMe.data.pendingOffers.some((o) => o.orderId === orderId)).toBe(true);
  });

  it('Edge Cases 9 & 10: Decline cooldown, sole-rider expiry Wave 2 re-offer, and Wave 4 post-escalation retry', async () => {
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: primaryRider.token,
      body: { locationPermissionGranted: true, ...OSOGBO_COORDS },
    });

    const { orderId } = await createPaidReadyRestaurantOrder(
      customerToken,
      merchantToken,
      restaurantBusinessId,
      restaurantMenuItemId,
    );

    // Sole rider ignores Wave 1 -> expires -> Wave 2 re-offers to sole rider (no lockout!)
    const db = getDb();
    const w1Offer = await db.queryOne<{ id: string }>(`SELECT id FROM delivery_offers WHERE order_id = $1`, [orderId]);
    expect(w1Offer).toBeTruthy();

    await db.execute(`UPDATE delivery_offers SET expires_at = NOW() - INTERVAL '5 seconds' WHERE id = $1`, [w1Offer!.id]);
    await processExpiredDispatchOffers();

    const w2Offers = await api<{ offers: Array<{ id: string; dispatchWave: number }> }>('/api/rider/offers', {
      token: primaryRider.token,
    });
    expect(w2Offers.data.offers.length).toBe(1);
    expect(w2Offers.data.offers[0].dispatchWave).toBe(2);

    // Force cycle to Wave 4 / ESCALATED_TO_OPS after prior w4 offer expired -> re-triggering MUST create a real new offer!
    const cycle = await db.queryOne<{ id: string }>(`SELECT id FROM dispatch_cycles WHERE order_id = $1`, [orderId]);
    await db.execute(`UPDATE delivery_offers SET status = 'EXPIRED' WHERE order_id = $1`, [orderId]);
    await db.execute(
      `INSERT INTO delivery_offers (
         id, dispatch_cycle_id, order_id, rider_id, dispatch_wave, status,
         estimated_pickup_seconds, estimated_pickup_distance_meters, estimated_earnings_kobo,
         ranking_summary, idempotency_key, expires_at, created_at
       ) VALUES ($1, $2, $3, $4, 4, 'EXPIRED', 120, 500, 65000, 'test', $5, NOW() - INTERVAL '1 minute', NOW() - INTERVAL '2 minutes')`,
      [crypto.randomUUID(), cycle!.id, orderId, primaryRider.riderId, `offer:${cycle!.id}:w4:a1:${primaryRider.riderId}`],
    );
    await db.execute(`UPDATE dispatch_cycles SET current_wave = 4, status = 'ESCALATED_TO_OPS' WHERE id = $1`, [cycle!.id]);

    const retriedCycle = await dispatchOrderWave(orderId);
    expect(retriedCycle.status).toBe('SEARCHING');
    const postRetryOffers = await api<{ offers: Array<{ id: string; dispatchWave: number }> }>('/api/rider/offers', {
      token: primaryRider.token,
    });
    expect(postRetryOffers.data.offers.length).toBe(1);
    expect(postRetryOffers.data.offers[0].dispatchWave).toBe(4);

    // Edge Case 9: Rider explicitly declines -> excluded from this order & cannot re-accept declined offer
    const declOfferId = postRetryOffers.data.offers[0].id;
    const declineRes = await api(`/api/rider/offers/${declOfferId}/decline`, {
      method: 'POST',
      token: primaryRider.token,
      body: { reason: 'Too busy' },
    });
    expect(declineRes.status).toBe(200);
    const afterDeclineJobs = await api<{ offers: Array<{ orderId: string }> }>('/api/rider/jobs', {
      token: primaryRider.token,
    });
    expect(afterDeclineJobs.data.offers.some((o) => o.orderId === orderId)).toBe(false);
  });

  it('Edge Case 12: Duplicate concurrent dispatch attempts create strictly 1 cycle and 1 active offer', async () => {
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: primaryRider.token,
      body: { locationPermissionGranted: true, ...OSOGBO_COORDS },
    });

    const { orderId } = await createPaidReadyRestaurantOrder(
      customerToken,
      merchantToken,
      restaurantBusinessId,
      restaurantMenuItemId,
    );

    // Concurrent calls on the already-active Wave 1 order must be idempotent
    await Promise.all([
      dispatchOrderWave(orderId),
      dispatchOrderWave(orderId),
      api(`/api/admin/dispatch/orders/${orderId}/trigger`, { method: 'POST', token: adminToken }),
    ]);

    const db = getDb();
    const cycles = await db.query(`SELECT id FROM dispatch_cycles WHERE order_id = $1`, [orderId]);
    const pendingOffers = await db.query(
      `SELECT id FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId],
    );
    expect(cycles.rows.length).toBe(1);
    expect(pendingOffers.rows.length).toBe(1);
  });

  it('Stale GPS (>5m) marks rider ineligible in BOTH Admin and Dispatch; going online auto-dispatches waiting escalated orders', async () => {
    // Customer order ready while no riders are online -> immediately ESCALATED_TO_OPS
    const waitingOrder = await createPaidReadyRestaurantOrder(
      customerToken,
      merchantToken,
      restaurantBusinessId,
      restaurantMenuItemId,
    );

    const db = getDb();
    const preCycle = await db.queryOne<{ status: string }>(`SELECT status FROM dispatch_cycles WHERE order_id = $1`, [
      waitingOrder.orderId,
    ]);
    expect(preCycle?.status).toBe('ESCALATED_TO_OPS');

    // Primary rider goes online -> automatically dispatches the waiting ESCALATED_TO_OPS order!
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: primaryRider.token,
      body: { locationPermissionGranted: true, ...OSOGBO_COORDS },
    });

    const jobsAfterOnline = await api<{ offers: Array<{ orderId: string }> }>('/api/rider/jobs', {
      token: primaryRider.token,
    });
    expect(jobsAfterOnline.data.offers.some((o) => o.orderId === waitingOrder.orderId)).toBe(true);

    // Backdate rider GPS >6 minutes -> Admin overview must mark NOT ELIGIBLE (not falsely ONLINE & eligible!)
    await db.execute(
      `UPDATE rider_latest_location SET received_at = NOW() - INTERVAL '6 minutes' WHERE rider_id = $1`,
      [primaryRider.riderId],
    );
    const staleOv = await api<{
      riders: Array<{ id: string; dispatchEligibility?: { eligible: boolean; primaryReason: string | null } }>;
    }>('/api/admin/dispatch/overview', { token: adminToken });
    const staleRiderOv = staleOv.data.riders.find((r) => r.id === primaryRider.riderId);
    expect(staleRiderOv?.dispatchEligibility?.eligible).toBe(false);
    expect(staleRiderOv?.dispatchEligibility?.primaryReason).toContain('Stale GPS position');

    // Ensure hydrateOrders accepts empty arrays cleanly without throwing
    expect(await hydrateOrders([])).toEqual([]);
  });

  it('Stale GPS recovery: ONLINE rider with >5m stale GPS refreshes via POST /api/rider/location and auto-dispatches waiting ESCALATED_TO_OPS orders', async () => {
    const db = getDb();
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: primaryRider.token,
      body: { locationPermissionGranted: true, ...OSOGBO_COORDS },
    });

    // Simulate stationary GPS drift (>6m old) while rider remains ONLINE
    await db.execute(
      `UPDATE rider_latest_location SET received_at = NOW() - INTERVAL '6 minutes' WHERE rider_id = $1`,
      [primaryRider.riderId],
    );

    // Paid ready order arrives while sole online rider has stale GPS -> cycle enters ESCALATED_TO_OPS with 0 offers
    const escalatedOrder = await createPaidReadyRestaurantOrder(
      customerToken,
      merchantToken,
      restaurantBusinessId,
      restaurantMenuItemId,
    );

    const preCycle = await db.queryOne<{ status: string }>(
      `SELECT status FROM dispatch_cycles WHERE order_id = $1`,
      [escalatedOrder.orderId],
    );
    expect(preCycle?.status).toBe('ESCALATED_TO_OPS');

    const preOffers = await api<{ offers: Array<{ orderId: string }> }>('/api/rider/jobs', {
      token: primaryRider.token,
    });
    expect(preOffers.data.offers.some((o) => o.orderId === escalatedOrder.orderId)).toBe(false);

    // Rider app sends fresh stationary heartbeat via POST /api/rider/location
    const locRes = await api<{ accepted: boolean; deduplicated: boolean }>('/api/rider/location', {
      method: 'POST',
      token: primaryRider.token,
      body: {
        ...OSOGBO_COORDS,
        headingDegrees: null,
        speedMps: null,
        recordedAt: new Date().toISOString(),
      },
    });
    expect(locRes.status).toBe(200);
    expect(locRes.data.accepted).toBe(true);
    expect(locRes.data.deduplicated).toBe(false);

    // Waiting escalated order must now be auto-dispatched and visible in both /me and /jobs
    const [meRes, jobsRes, postCycle, ovRes] = await Promise.all([
      api<{ pendingOffers: Array<{ orderId: string }> }>('/api/rider/me', { token: primaryRider.token }),
      api<{ offers: Array<{ orderId: string }> }>('/api/rider/jobs', { token: primaryRider.token }),
      db.queryOne<{ status: string }>(`SELECT status FROM dispatch_cycles WHERE order_id = $1`, [
        escalatedOrder.orderId,
      ]),
      api<{
        realtimeDiagnostics?: {
          supabaseBroadcastConfigured: boolean;
          supabaseClientTokenConfigured: boolean;
          missingBroadcastVars: string[];
          missingClientTokenVars: string[];
        };
      }>('/api/admin/dispatch/overview', { token: adminToken }),
    ]);

    expect(postCycle?.status).toBe('SEARCHING');
    expect(meRes.data.pendingOffers.some((o) => o.orderId === escalatedOrder.orderId)).toBe(true);
    expect(jobsRes.data.offers.some((o) => o.orderId === escalatedOrder.orderId)).toBe(true);
    expect(ovRes.data.realtimeDiagnostics).toBeDefined();
    expect(typeof ovRes.data.realtimeDiagnostics?.supabaseClientTokenConfigured).toBe('boolean');
  });

  it('Diagnostics DevTools API: ingests sanitized mobile logs, inspects 7-step rider dispatch flow, and clears logs', async () => {
    const db = getDb();

    // 1. Rider submits mobile telemetry batch including sensitive keys that must be redacted
    const telemetryRes = await api<{ accepted: number }>('/api/rider/telemetry', {
      method: 'POST',
      token: primaryRider.token,
      body: {
        entries: [
          {
            level: 'warn',
            event: 'fg_gps_accuracy_rejected',
            message: 'GPS accuracy weak (±190m)',
            route: '/api/rider/location',
            statusCode: 422,
            details: {
              accuracyMeters: 190,
              token: 'super-secret-bearer-token',
              authorization: 'Bearer secret123',
            },
          },
          {
            level: 'info',
            event: 'mobile_http_ok',
            message: 'POST /api/rider/availability/online -> 200',
            route: '/api/rider/availability/online',
            statusCode: 200,
          },
        ],
      },
    });
    expect(telemetryRes.status).toBe(201);
    expect(telemetryRes.data.accepted).toBe(2);

    // 2. Admin queries filtered mobile logs and verifies secret redaction
    const logsRes = await api<{
      logs: Array<{
        id: string;
        source: string;
        level: string;
        event: string;
        riderId: string | null;
        statusCode: number | null;
        details: Record<string, unknown>;
      }>;
    }>(`/api/admin/dispatch/logs?source=MOBILE_APP&level=warn&riderId=${encodeURIComponent(primaryRider.riderId)}`, {
      token: adminToken,
    });
    expect(logsRes.status).toBe(200);
    expect(logsRes.data.logs.length).toBe(1);
    expect(logsRes.data.logs[0].source).toBe('MOBILE_APP');
    expect(logsRes.data.logs[0].statusCode).toBe(422);
    expect(logsRes.data.logs[0].details.token).toBe('[REDACTED]');
    expect(logsRes.data.logs[0].details.authorization).toBe('[REDACTED]');

    // 3. Rider goes online with fresh GPS -> flow inspector reports PASS on GPS & eligibility
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: primaryRider.token,
      body: { locationPermissionGranted: true, ...OSOGBO_COORDS },
    });

    const freshInspect = await api<{
      riderId: string;
      pendingOffersCount: number;
      flowSteps: Array<{ key: string; status: string; detail: string }>;
    }>(`/api/admin/dispatch/riders/${primaryRider.riderId}/inspect`, { token: adminToken });
    expect(freshInspect.status).toBe(200);
    expect(freshInspect.data.flowSteps.find((s) => s.key === 'gps_freshness')?.status).toBe('PASS');
    expect(freshInspect.data.flowSteps.find((s) => s.key === 'dispatch_eligibility')?.status).toBe('PASS');

    // Backdate GPS > 6m -> flow inspector immediately flags gps_freshness & dispatch_eligibility as FAIL
    await db.execute(
      `UPDATE rider_latest_location SET received_at = NOW() - INTERVAL '6 minutes' WHERE rider_id = $1`,
      [primaryRider.riderId],
    );
    const staleInspect = await api<{
      flowSteps: Array<{ key: string; status: string; detail: string }>;
    }>(`/api/admin/dispatch/riders/${primaryRider.riderId}/inspect`, { token: adminToken });
    expect(staleInspect.status).toBe(200);
    expect(staleInspect.data.flowSteps.find((s) => s.key === 'gps_freshness')?.status).toBe('FAIL');
    expect(staleInspect.data.flowSteps.find((s) => s.key === 'dispatch_eligibility')?.status).toBe('FAIL');

    // 4. Admin clears diagnostic logs cleanly
    const clearRes = await api<{ deletedCount: number }>('/api/admin/dispatch/logs', {
      method: 'DELETE',
      token: adminToken,
    });
    expect(clearRes.status).toBe(200);
    expect(clearRes.data.deletedCount).toBeGreaterThanOrEqual(2);

    const emptyLogs = await api<{ logs: unknown[] }>('/api/admin/dispatch/logs', { token: adminToken });
    expect(emptyLogs.status).toBe(200);
    expect(emptyLogs.data.logs.length).toBe(0);
  });
});
