import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type http from 'node:http';
import crypto from 'node:crypto';
import { createApiApp } from '../src/server/app';
import { closeDb, getDb, setTestDb } from '../src/server/db/client';
import { createLocalDevPgExecutor } from '../src/server/db/localDevPg';
import { runMigrations } from '../src/server/db/migrations';
import { seedInitialData } from '../src/server/db/seed';
import { processExpiredDispatchOffers, dispatchOrderWave } from '../src/server/services/dispatchService';
import { fetchRiderMeForTest, installTestOtpCapture, verifyTestEmailOtp } from './helpers/otpTestHelper';

const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let server: http.Server;
let baseUrl = '';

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

  const res = await fetch(`${baseUrl}${path}`, {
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

describe('Nítòsí Rider Dispatch, Geospatial Routing & Emergency SOS Integration', () => {
  let adminToken = '';
  let customerToken = '';
  let merchantToken = '';

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ENABLE_DEMO_DATA = 'true';
    process.env.NITOSI_SESSION_SECRET = 'test-session-secret-for-nitosi-rider-suite-2026';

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
        email: 'ops.lead@nitosi.ng',
        fullName: 'Nítòsí Ops Lead',
        password: 'OpsSecurePassword2026!',
      },
    });
    expect(adminClaim.status).toBe(200);
    adminToken = adminClaim.data.token;

    customerToken = (await login('ada.customer@nitosi.ng', 'CustomerDemo2026!')).token;
    merchantToken = (await login('kitchen@oriolokun.ng', 'MerchantDemo2026!')).token;
  }, 30_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (server) server.close(() => resolve());
      else resolve();
    });
    await closeDb();
  });

  it('1. Enforces strict role & rider identity isolation across customer, merchant, and unapproved rider', async () => {
    // Customer blocked from rider jobs & offers
    const custJobs = await api('/api/rider/jobs', { token: customerToken });
    expect(custJobs.status).toBe(403);

    const custOffers = await api('/api/rider/offers', { token: customerToken });
    expect(custOffers.status).toBe(403);

    // Merchant blocked from rider jobs
    const merchJobs = await api('/api/rider/jobs', { token: merchantToken });
    expect(merchJobs.status).toBe(403);

    // Existing customer email cannot auto-promote to rider account
    const promoteAttempt = await api('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Adesewa Fake Rider',
        email: 'ada.customer@nitosi.ng',
        phone: '+234 806 341 9021',
        password: 'RiderPassword2026!',
        residentialAddress: 'Plot 14 Gbongan Road, Osogbo',
        operatingArea: 'Oke-Fia',
        vehicleType: 'MOTORCYCLE',
        plateNumber: 'OSG-999-AA',
        vehicleModel: 'Bajaj Boxer BM150',
        emergencyContactName: 'Tunde',
        emergencyContactPhone: '+234 803 111 2222',
      },
    });
    expect(promoteAttempt.status).toBe(409);

    // Pending seeded rider (Damilola) cannot go online until admin approves
    const pendingRider = await login('rider.damilola@nitosi.ng', 'NitosiRider2026!');
    const goOnlineBlocked = await api('/api/rider/availability/online', {
      method: 'POST',
      token: pendingRider.token,
      body: { locationPermissionGranted: true, latitude: 7.7798, longitude: 4.5442, accuracyMeters: 10 },
    });
    expect(goOnlineBlocked.status).toBe(403);
  });

  it('2. Validates vehicle ownership photo uploads, private blob access, and re-verification on bike change', async () => {
    const restoreOtp = installTestOtpCapture();
    let riderToken = '';
    try {
      const regRes = await api<{ requiresEmailVerification: boolean }>('/api/rider/register', {
        method: 'POST',
        body: {
          fullName: 'Segun Ogunbiyi',
          email: 'rider.segun@nitosi.ng',
          phone: '+234 803 555 1212',
          password: 'RiderPassword2026!',
          residentialAddress: '22 Station Road, Olaiya, Osogbo',
          operatingArea: 'Olaiya',
          vehicleType: 'MOTORCYCLE',
          plateNumber: 'OSG-512-AB',
          vehicleModel: 'TVS HLX 125',
          emergencyContactName: 'Funke Ogunbiyi',
          emergencyContactPhone: '+234 805 222 3333',
        },
      });
      expect(regRes.status).toBe(201);
      riderToken = (await verifyTestEmailOtp(baseUrl, 'rider.segun@nitosi.ng')).token;
    } finally {
      restoreOtp();
    }
    const me = await fetchRiderMeForTest(baseUrl, riderToken);
    expect(me.rider.verificationStatus).toBe('NOT_SUBMITTED');
    const riderId = me.rider.id;

    // Submit before upload must fail
    const prematureSubmit = await api('/api/rider/verification/submit', {
      method: 'POST',
      token: riderToken,
    });
    expect(prematureSubmit.status).toBe(400);

    // Fake .jpg plain text rejected via magic-byte check
    const fakePhoto = await api('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: riderToken,
      body: {
        imageBase64: Buffer.from('not-actually-a-jpeg-image-payload').toString('base64'),
        mimeType: 'image/jpeg',
        filename: 'fake.jpg',
      },
    });
    expect(fakePhoto.status).toBe(400);

    // Valid PNG upload succeeds
    const validUpload = await api<{ document: { id: string } }>('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: riderToken,
      body: {
        imageBase64: VALID_PNG_BASE64,
        mimeType: 'image/png',
        filename: 'boxer-plate.png',
      },
    });
    expect(validUpload.status).toBe(201);
    const docId = validUpload.data.document.id;

    // Submit for administrative review -> PENDING_REVIEW
    const submitRes = await api<{ rider: { verificationStatus: string } }>('/api/rider/verification/submit', {
      method: 'POST',
      token: riderToken,
    });
    expect(submitRes.status).toBe(200);
    expect(submitRes.data.rider.verificationStatus).toBe('PENDING_REVIEW');

    // Customer cannot view private vehicle photo blob (403)
    const custBlobAttempt = await api(`/api/rider/verification-photos/${docId}`, {
      token: customerToken,
    });
    expect(custBlobAttempt.status).toBe(403);

    // Admin can fetch private vehicle photo blob (200)
    const adminBlob = await api(`/api/admin/riders/${riderId}/documents/${docId}`, {
      token: adminToken,
    });
    expect(adminBlob.status).toBe(200);
    expect(adminBlob.headers.get('content-type')).toContain('image/png');

    // Admin approves rider
    const approveRes = await api<{ rider: { verificationStatus: string } }>(`/api/admin/riders/${riderId}/review`, {
      method: 'POST',
      token: adminToken,
      body: { decision: 'APPROVED', reason: 'Plate and motorcycle photo clearly verified.' },
    });
    expect(approveRes.status).toBe(200);
    expect(approveRes.data.rider.verificationStatus).toBe('APPROVED');

    // Rider goes online
    const onlineRes = await api<{ rider: { availabilityStatus: string } }>('/api/rider/availability/online', {
      method: 'POST',
      token: riderToken,
      body: { locationPermissionGranted: true, latitude: 7.7712, longitude: 4.5521, accuracyMeters: 10 },
    });
    expect(onlineRes.status).toBe(200);
    expect(onlineRes.data.rider.availabilityStatus).toBe('ONLINE');

    // Replacing bike photo on an APPROVED rider resets status to PENDING_REVIEW and forces OFFLINE
    const replaceRes = await api<{ reapprovalTriggered: boolean }>('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: riderToken,
      body: {
        imageBase64: VALID_PNG_BASE64,
        mimeType: 'image/png',
        filename: 'new-bike.png',
      },
    });
    expect(replaceRes.status).toBe(201);
    expect(replaceRes.data.reapprovalTriggered).toBe(true);

    const statusAfter = await api<{ verificationStatus: string }>('/api/rider/verification/status', {
      token: riderToken,
    });
    expect(statusAfter.status).toBe(200);
    expect(statusAfter.data.verificationStatus).toBe('PENDING_REVIEW');

    // Re-approve and put offline cleanly for later tests
    await api(`/api/admin/riders/${riderId}/review`, {
      method: 'POST',
      token: adminToken,
      body: { decision: 'APPROVED', reason: 'Re-verified replacement motorcycle.' },
    });
  });

  it('3. Filters invalid, low-accuracy, stale, offline, and duplicate stationary GPS coordinates', async () => {
    const tunde = await login('rider.tunde@nitosi.ng', 'NitosiRider2026!');

    // Null Island (0,0) rejected
    const nullIsland = await api('/api/rider/location', {
      method: 'POST',
      token: tunde.token,
      body: { latitude: 0, longitude: 0, accuracyMeters: 10 },
    });
    expect(nullIsland.status).toBe(400);

    // Low GPS accuracy (>150m) rejected
    const lowAcc = await api('/api/rider/location', {
      method: 'POST',
      token: tunde.token,
      body: { latitude: 7.7755, longitude: 4.5502, accuracyMeters: 220 },
    });
    expect(lowAcc.status).toBe(422);

    // Stale reading (>2m old) rejected
    const staleTs = new Date(Date.now() - 4 * 60 * 1000).toISOString();
    const stale = await api('/api/rider/location', {
      method: 'POST',
      token: tunde.token,
      body: { latitude: 7.7755, longitude: 4.5502, accuracyMeters: 12, recordedAt: staleTs },
    });
    expect(stale.status).toBe(422);

    // Valid moved coordinate accepted and not deduplicated
    const valid1 = await api<{ accepted: boolean; deduplicated: boolean }>('/api/rider/location', {
      method: 'POST',
      token: tunde.token,
      body: { latitude: 7.7762, longitude: 4.5512, accuracyMeters: 9, headingDegrees: 90, speedMps: 6 },
    });
    expect(valid1.status).toBe(200);
    expect(valid1.data.accepted).toBe(true);
    expect(valid1.data.deduplicated).toBe(false);

    // Immediate identical coordinate deduplicated (<8m within 12s)
    const dup = await api<{ accepted: boolean; deduplicated: boolean }>('/api/rider/location', {
      method: 'POST',
      token: tunde.token,
      body: { latitude: 7.77621, longitude: 4.55121, accuracyMeters: 9 },
    });
    expect(dup.status).toBe(200);
    expect(dup.data.deduplicated).toBe(true);

    // Offline rider cannot submit live GPS updates
    await api('/api/rider/availability/offline', { method: 'POST', token: tunde.token });
    const offlinePing = await api('/api/rider/location', {
      method: 'POST',
      token: tunde.token,
      body: { latitude: 7.777, longitude: 4.552, accuracyMeters: 10 },
    });
    expect(offlinePing.status).toBe(409);
  });

  it('4. Blocks pharmacy dispatch until prescription verification is confirmed by pharmacist', async () => {
    const db = getDb();
    const pharm = await db.queryOne<{ id: string }>(
      "SELECT id FROM businesses WHERE slug = 'alafia-communal-pharmacy-olaiya' LIMIT 1",
    );
    const augmentin = await db.queryOne<{ id: string }>(
      "SELECT id FROM pharmacy_products WHERE business_id = $1 AND requires_prescription = TRUE LIMIT 1",
      [pharm!.id],
    );
    expect(augmentin).toBeTruthy();

    // Place a prescription delivery order as customer
    const createRes = await api<{ order: { id: string; status: string; requiresPrescriptionValidation: boolean } }>(
      '/api/orders',
      {
        method: 'POST',
        token: customerToken,
        body: {
          businessId: pharm!.id,
          fulfilmentMethod: 'DELIVERY',
          deliveryArea: 'Oke-Fia',
          deliveryAddress: 'Plot 14, Gbongan Road, Osogbo',
          prescriptionReference: 'RX-OSG-2026-8841',
          items: [{ pharmacyProductId: augmentin!.id, quantity: 1 }],
        },
      },
    );
    expect(createRes.status).toBe(201);
    const orderId = createRes.data.order.id;
    expect(createRes.data.order.status).toBe('AWAITING_PRESCRIPTION_VERIFICATION');

    // Mark payment PAID in DB (simulating verified gateway webhook)
    await db.execute("UPDATE orders SET payment_status = 'PAID' WHERE id = $1", [orderId]);

    // Dispatch trigger MUST fail while prescription is unverified
    const blockedDispatch = await api(`/api/admin/dispatch/orders/${orderId}/trigger`, {
      method: 'POST',
      token: adminToken,
    });
    expect(blockedDispatch.status).toBe(409);

    // Even if someone tried forcing status READY in DB without prescription_verified = TRUE, dispatch still blocks
    await db.execute("UPDATE orders SET status = 'READY_FOR_DISPATCH' WHERE id = $1", [orderId]);
    const stillBlocked = await api(`/api/admin/dispatch/orders/${orderId}/trigger`, {
      method: 'POST',
      token: adminToken,
    });
    expect(stillBlocked.status).toBe(409);

    // Pharmacist verifies prescription via merchant API -> dispatch succeeds once verified
    await db.execute("UPDATE orders SET status = 'AWAITING_PRESCRIPTION_VERIFICATION' WHERE id = $1", [orderId]);
    const pharmToken = (await login('desk@alafiacommunal.ng', 'MerchantDemo2026!')).token;

    const acceptRes = await api(`/api/merchant/orders/${orderId}/status`, {
      method: 'POST',
      token: pharmToken,
      body: {
        nextStatus: 'ACCEPTED',
        note: 'Prescription RX-OSG-2026-8841 verified by Pharm. Tunde.',
        verifyPrescription: true,
      },
    });
    expect(acceptRes.status).toBe(200);

    await api(`/api/merchant/orders/${orderId}/status`, {
      method: 'POST',
      token: pharmToken,
      body: { nextStatus: 'PREPARING', note: 'Dispensing antibiotic pack.' },
    });

    // Bring one rider online near Alafia Pharmacy before releasing READY_FOR_DISPATCH
    const sadiq = await login('rider.sadiq@nitosi.ng', 'NitosiRider2026!');
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: sadiq.token,
      body: { locationPermissionGranted: true, latitude: 7.769, longitude: 4.5565, accuracyMeters: 10 },
    });

    const readyRes = await api(`/api/merchant/orders/${orderId}/status`, {
      method: 'POST',
      token: pharmToken,
      body: { nextStatus: 'READY_FOR_DISPATCH', note: 'Sealed and verified for dispatch.' },
    });
    expect(readyRes.status).toBe(200);

    // Verify dispatch cycle was automatically created after verification & readiness
    const cycle = await db.queryOne<{ status: string }>('SELECT status FROM dispatch_cycles WHERE order_id = $1', [
      orderId,
    ]);
    expect(cycle?.status).toBe('SEARCHING');

    // Clean up offers for this order so next tests start with predictable pool
    await db.execute("UPDATE delivery_offers SET status = 'CANCELLED' WHERE order_id = $1", [orderId]);
  });

  it('5. Ranks candidates by road ETA rather than straight-line distance, expands waves on decline, and persists expirations', async () => {
    const db = getDb();

    // Put all riders offline first so we control exact candidate geometry
    await db.execute("UPDATE rider_profiles SET availability_status = 'OFFLINE', operational_state = 'OFFLINE'");

    const tunde = await login('rider.tunde@nitosi.ng', 'NitosiRider2026!');
    const sadiq = await login('rider.sadiq@nitosi.ng', 'NitosiRider2026!');
    const kunle = await login('rider.kunle@nitosi.ng', 'NitosiRider2026!');
    const segun = await login('rider.segun@nitosi.ng', 'RiderPassword2026!');

    // Create a clean test merchant at (7.7735, 4.5545) so we can verify straight-line vs road-ETA contrast
    const merchantRow = await db.queryOne<{ id: string }>(
      "SELECT id FROM businesses WHERE slug = 'oluyole-care-pharmacy-oke-fia' LIMIT 1",
    );
    await db.execute('UPDATE businesses SET latitude = 7.7735, longitude = 4.5545 WHERE id = $1', [merchantRow!.id]);

    // Equalize rider fairness/reliability stats so road ETA cleanly governs ranking
    await db.execute(
      `UPDATE rider_profiles
       SET declined_offers_count = 0, expired_offers_count = 0, idle_since_at = NOW()`,
    );

    // Rider Near (Sadiq) = 7.7640, 4.5545 (~1,056m straight-line, crosses Oja Oba central bottleneck 7.772 -> slow ETA ~340s)
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: sadiq.token,
      body: { locationPermissionGranted: true, latitude: 7.764, longitude: 4.5545, accuracyMeters: 8 },
    });

    // Rider Farther Straight-Line (Tunde) = 7.7856, 4.5545 (~1,346m straight-line, clear northern road -> faster ETA ~229s)
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: tunde.token,
      body: { locationPermissionGranted: true, latitude: 7.7856, longitude: 4.5545, accuracyMeters: 8 },
    });

    // Third rider (Kunle) slightly farther at 7.7875, 4.5545 (~1,557m -> ~264s, still faster than Sadiq across market!)
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: kunle.token,
      body: { locationPermissionGranted: true, latitude: 7.7875, longitude: 4.5545, accuracyMeters: 8 },
    });

    // Fourth rider (Segun) at 7.7890, 4.5545 (~1,720m -> Wave 2/3)
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: segun.token,
      body: { locationPermissionGranted: true, latitude: 7.789, longitude: 4.5545, accuracyMeters: 8 },
    });

    // Insert a READY_FOR_DISPATCH food order at this business
    const custRow = await db.queryOne<{ id: string }>("SELECT id FROM users WHERE email = 'ada.customer@nitosi.ng'");
    const orderId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    await db.execute(
      `INSERT INTO orders (
         id, order_number, order_category, customer_id, business_id, fulfilment_method,
         delivery_area, delivery_address, delivery_instructions,
         requires_pharmacist_confirmation, requires_prescription_validation, prescription_verified,
         subtotal_kobo, delivery_fee_kobo, service_fee_kobo, total_kobo,
         status, payment_status, payment_provider, payment_reference, created_at, updated_at
       ) VALUES ($1, 'ORD-ETA-TEST-01', 'RESTAURANT', $2, $3, 'DELIVERY', 'Oke-Fia', '10 Gbongan Rd', 'Ring bell', FALSE, FALSE, FALSE, 500000, 75000, 12500, 587500, 'READY_FOR_DISPATCH', 'PAID', 'FLUTTERWAVE', 'FLW-ETA-01', $4, $4)`,
      [orderId, custRow!.id, merchantRow!.id, nowIso],
    );

    // Trigger Wave 1 dispatch
    const cycle = await dispatchOrderWave(orderId);
    expect(cycle.currentWave).toBe(1);

    const candidateTunde = cycle.candidatesSnapshot.find((c) => c.riderName === 'Tunde Adeyemi')!;
    const candidateSadiq = cycle.candidatesSnapshot.find((c) => c.riderName === 'Sadiq Ibrahim')!;
    // Straight line: Sadiq is CLOSER (1056m < 1346m), yet Road ETA: Tunde is FASTER (~229s < ~340s)
    expect(candidateSadiq.straightLineMeters).toBeLessThan(candidateTunde.straightLineMeters);
    expect(candidateTunde.roadEtaSeconds).toBeLessThan(candidateSadiq.roadEtaSeconds);

    // Wave 1 (1 offer) must go to Tunde, NOT Sadiq!
    const tundeOffers = await api<{ offers: Array<{ id: string }> }>('/api/rider/offers', { token: tunde.token });
    const sadiqOffersBefore = await api<{ offers: Array<{ id: string }> }>('/api/rider/offers', {
      token: sadiq.token,
    });
    expect(tundeOffers.data.offers.length).toBe(1);
    expect(sadiqOffersBefore.data.offers.length).toBe(0);

    // Tunde declines Wave 1 -> Wave 2 triggers automatically to next 2 best candidates (Kunle & Segun)
    const declineRes = await api<{ declined: boolean; nextWaveTriggered: boolean }>(
      `/api/rider/offers/${tundeOffers.data.offers[0].id}/decline`,
      { method: 'POST', token: tunde.token, body: { reason: 'Traffic check' } },
    );
    expect(declineRes.status).toBe(200);
    expect(declineRes.data.declined).toBe(true);
    expect(declineRes.data.nextWaveTriggered).toBe(true);

    const kunleOffers = await api<{ offers: Array<{ id: string }> }>('/api/rider/offers', { token: kunle.token });
    const segunOffers = await api<{ offers: Array<{ id: string }> }>('/api/rider/offers', { token: segun.token });
    expect(kunleOffers.data.offers.length).toBe(1);
    expect(segunOffers.data.offers.length).toBe(1);

    // Test persistent PostgreSQL offer expiration (simulate Wave 2 expiring via DB timestamp + worker)
    await db.execute(
      `UPDATE delivery_offers SET expires_at = NOW() - INTERVAL '5 seconds' WHERE id = $1`,
      [segunOffers.data.offers[0].id],
    );
    const expSummary = await processExpiredDispatchOffers();
    expect(expSummary.expiredOffers).toBeGreaterThanOrEqual(1);

    const expiredOfferRow = await db.queryOne<{ status: string }>(
      'SELECT status FROM delivery_offers WHERE id = $1',
      [segunOffers.data.offers[0].id],
    );
    expect(expiredOfferRow?.status).toBe('EXPIRED');

    // Clean up offers for next concurrency test
    await db.execute("UPDATE delivery_offers SET status = 'CANCELLED' WHERE order_id = $1", [orderId]);
  });

  it('6. Guarantees atomic exclusive assignment under concurrent accept calls & executes full SOS Rescue + Delivery Lifecycle', async () => {
    const db = getDb();

    const kunle = await login('rider.kunle@nitosi.ng', 'NitosiRider2026!');
    const segun = await login('rider.segun@nitosi.ng', 'RiderPassword2026!');
    const sadiq = await login('rider.sadiq@nitosi.ng', 'NitosiRider2026!');

    // Create a fresh ready order with Wave 2 (2 concurrent offers)
    const custRow = await db.queryOne<{ id: string }>("SELECT id FROM users WHERE email = 'ada.customer@nitosi.ng'");
    const bizRow = await db.queryOne<{ id: string }>(
      "SELECT id FROM businesses WHERE slug = 'ori-olokun-heritage-kitchen-dada-estate' LIMIT 1",
    );
    const orderId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    await db.execute(
      `INSERT INTO orders (
         id, order_number, order_category, customer_id, business_id, fulfilment_method,
         delivery_area, delivery_address, delivery_instructions,
         requires_pharmacist_confirmation, requires_prescription_validation, prescription_verified,
         subtotal_kobo, delivery_fee_kobo, service_fee_kobo, total_kobo,
         status, payment_status, payment_provider, payment_reference, created_at, updated_at
       ) VALUES ($1, 'ORD-ATOMIC-SOS-99', 'RESTAURANT', $2, $3, 'DELIVERY', 'Oke-Fia', '14 Gbongan Rd', 'Call at gate', FALSE, FALSE, FALSE, 650000, 75000, 16250, 741250, 'READY_FOR_DISPATCH', 'PAID', 'PAYSTACK', 'PSK-ATOMIC-99', $4, $4)`,
      [orderId, custRow!.id, bizRow!.id, nowIso],
    );

    // Move Kunle & Segun online near Ori-Olokun and trigger Wave 2 (up to 2 offers simultaneously)
    await db.execute("UPDATE rider_profiles SET availability_status = 'OFFLINE', operational_state = 'OFFLINE'");
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: kunle.token,
      body: { locationPermissionGranted: true, latitude: 7.784, longitude: 4.5705, accuracyMeters: 10 },
    });
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: segun.token,
      body: { locationPermissionGranted: true, latitude: 7.7835, longitude: 4.5698, accuracyMeters: 10 },
    });

    await dispatchOrderWave(orderId, { forceWave: 2 });

    const kunleOffer = (await api<{ offers: Array<{ id: string }> }>('/api/rider/offers', { token: kunle.token })).data
      .offers[0];
    const segunOffer = (await api<{ offers: Array<{ id: string }> }>('/api/rider/offers', { token: segun.token })).data
      .offers[0];
    expect(kunleOffer).toBeTruthy();
    expect(segunOffer).toBeTruthy();

    // Concurrent simultaneous accept race -> strictly 1 wins (200), 1 loses (409)
    const [r1, r2] = await Promise.all([
      api<{ deliveryId?: string }>(`/api/rider/offers/${kunleOffer.id}/accept`, {
        method: 'POST',
        token: kunle.token,
      }),
      api<{ deliveryId?: string }>(`/api/rider/offers/${segunOffer.id}/accept`, {
        method: 'POST',
        token: segun.token,
      }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const winnerToken = r1.status === 200 ? kunle.token : segun.token;
    const loserToken = r1.status === 200 ? segun.token : kunle.token;
    const deliveryId = (r1.status === 200 ? r1.data.deliveryId : r2.data.deliveryId)!;

    // Customer authorized for live tracking; unrelated rider rejected (403)
    const custTrack = await api(`/api/orders/${orderId}/tracking`, { token: customerToken });
    expect(custTrack.status).toBe(200);
    const otherRiderTrack = await api(`/api/orders/${orderId}/tracking`, { token: sadiq.token });
    expect(otherRiderTrack.status).toBe(403);

    // Winner confirms arrived at pickup & picked up -> OUT_FOR_DELIVERY
    const arrivedPickup = await api(`/api/rider/delivery/${deliveryId}/arrived-pickup`, {
      method: 'POST',
      token: winnerToken,
      body: { latitude: 7.7845, longitude: 4.5712 },
    });
    expect(arrivedPickup.status).toBe(200);

    const pickedUp = await api(`/api/rider/delivery/${deliveryId}/picked-up`, {
      method: 'POST',
      token: winnerToken,
      body: { proofNote: 'Collected sealed food parcel' },
    });
    expect(pickedUp.status).toBe(200);

    // Cannot switch offline while committed to an active delivery
    const offlineBlocked = await api('/api/rider/availability/offline', {
      method: 'POST',
      token: winnerToken,
    });
    expect(offlineBlocked.status).toBe(409);

    // Bring Sadiq online nearby to serve as Emergency SOS Rescue rider
    await api('/api/rider/availability/online', {
      method: 'POST',
      token: sadiq.token,
      body: { locationPermissionGranted: true, latitude: 7.781, longitude: 4.565, accuracyMeters: 10 },
    });

    // Winner triggers CRITICAL SOS breakdown mid-delivery
    const sosRes = await api<{
      incident: { id: string; status: string };
      rescueDispatchTriggered: boolean;
    }>(`/api/rider/delivery/${deliveryId}/emergency`, {
      method: 'POST',
      token: winnerToken,
      body: {
        incidentType: 'VEHICLE_BREAKDOWN',
        severity: 'CRITICAL',
        latitude: 7.782,
        longitude: 4.564,
        description: 'Rear chain snapped on Ring Road; need immediate parcel handover.',
      },
    });
    expect(sosRes.status).toBe(201);
    expect(sosRes.data.rescueDispatchTriggered).toBe(true);
    expect(sosRes.data.incident.status).toBe('RESCUE_DISPATCHED');

    // SOS rider is safely forced OFFLINE
    const sosRiderAvail = await api<{ availabilityStatus: string }>('/api/rider/availability', {
      token: winnerToken,
    });
    expect(sosRiderAvail.data.availabilityStatus).toBe('OFFLINE');

    // Admin acknowledges SOS incident cleanly
    const ackRes = await api<{ incident: { status: string } }>(
      `/api/admin/emergencies/${sosRes.data.incident.id}/acknowledge`,
      { method: 'POST', token: adminToken },
    );
    expect(ackRes.status).toBe(200);
    expect(ackRes.data.incident.status).toBe('ACKNOWLEDGED');

    // Backup rider (Loser or Sadiq) receives isEmergencyRescue = true offer
    const [loserOffers, sadiqOffers] = await Promise.all([
      api<{ offers: Array<{ id: string; isEmergencyRescue: boolean }> }>('/api/rider/offers', { token: loserToken }),
      api<{ offers: Array<{ id: string; isEmergencyRescue: boolean }> }>('/api/rider/offers', { token: sadiq.token }),
    ]);

    const rescueToken = loserOffers.data.offers.length > 0 ? loserToken : sadiq.token;
    const rescueOffer = loserOffers.data.offers[0] || sadiqOffers.data.offers[0];
    expect(rescueOffer).toBeTruthy();
    expect(rescueOffer.isEmergencyRescue).toBe(true);

    // Rescue rider accepts atomically and completes handover -> dropoff -> completion
    const rescueAccept = await api<{ deliveryId: string }>(`/api/rider/offers/${rescueOffer.id}/accept`, {
      method: 'POST',
      token: rescueToken,
    });
    expect(rescueAccept.status).toBe(200);

    const rescuePickedUp = await api(`/api/rider/delivery/${rescueAccept.data.deliveryId}/picked-up`, {
      method: 'POST',
      token: rescueToken,
      body: { proofNote: 'Handover parcel collected from distressed rider' },
    });
    expect(rescuePickedUp.status).toBe(200);

    const arrivedDrop = await api(`/api/rider/delivery/${rescueAccept.data.deliveryId}/arrived-dropoff`, {
      method: 'POST',
      token: rescueToken,
    });
    expect(arrivedDrop.status).toBe(200);

    const completed = await api<{ earningsKobo: number }>(
      `/api/rider/delivery/${rescueAccept.data.deliveryId}/complete`,
      {
        method: 'POST',
        token: rescueToken,
        body: { proofNote: 'Handed safely to customer at gate' },
      },
    );
    expect(completed.status).toBe(200);
    expect(completed.data.earningsKobo).toBeGreaterThan(50000);

    // Admin resolves SOS incident
    const resolveSos = await api<{ incident: { status: string } }>(
      `/api/admin/emergencies/${sosRes.data.incident.id}/resolve`,
      {
        method: 'POST',
        token: adminToken,
        body: { resolutionNote: 'Parcel rescued by backup rider and mechanic dispatched.' },
      },
    );
    expect(resolveSos.status).toBe(200);
    expect(resolveSos.data.incident.status).toBe('RESOLVED');
  });

  it('7. Issues short-lived rider-scoped Supabase Realtime Broadcast JWTs only for approved riders', async () => {
    // Customer must be blocked from minting a rider realtime token
    const custAttempt = await api('/api/rider/realtime/token', {
      method: 'POST',
      token: customerToken,
    });
    expect(custAttempt.status).toBe(403);

    const sadiq = await login('rider.sadiq@nitosi.ng', 'NitosiRider2026!');
    const sadiqMe = await api<{ rider: { id: string } }>('/api/rider/me', { token: sadiq.token });
    expect(sadiqMe.status).toBe(200);
    const sadiqRiderId = sadiqMe.data.rider.id;

    // Approved rider gets ws fallback when Supabase Realtime env vars are unset
    const prevUrl = process.env.SUPABASE_URL;
    const prevAnon = process.env.SUPABASE_ANON_KEY;
    const prevSecret = process.env.SUPABASE_JWT_SECRET;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_JWT_SECRET;

    try {
      const wsFallback = await api<{ mode: string; channel: string }>('/api/rider/realtime/token', {
        method: 'POST',
        token: sadiq.token,
      });
      expect(wsFallback.status).toBe(200);
      expect(wsFallback.data.mode).toBe('ws');
      expect(wsFallback.data.channel).toBe(`rider:${sadiqRiderId}`);

      // When Supabase credentials + JWT secret are configured, mints a valid HS256 private channel token
      process.env.SUPABASE_URL = 'https://nitosi-test-ref.supabase.co';
      process.env.SUPABASE_ANON_KEY = 'anon-public-key-for-test';
      process.env.SUPABASE_JWT_SECRET = 'test-supabase-jwt-secret-min-32-chars-ok';

      const supaRes = await api<{
        mode: string;
        supabaseUrl: string;
        supabaseAnonKey: string;
        accessToken: string;
        channel: string;
      }>('/api/rider/realtime/token', {
        method: 'POST',
        token: sadiq.token,
      });

      expect(supaRes.status).toBe(200);
      expect(supaRes.data.mode).toBe('supabase');
      expect(supaRes.data.supabaseUrl).toBe('https://nitosi-test-ref.supabase.co');
      expect(supaRes.data.supabaseAnonKey).toBe('anon-public-key-for-test');
      expect(supaRes.data.channel).toBe(`rider:${sadiqRiderId}`);

      const [headerB64, payloadB64, sig] = supaRes.data.accessToken.split('.');
      const expectedSig = crypto
        .createHmac('sha256', process.env.SUPABASE_JWT_SECRET)
        .update(`${headerB64}.${payloadB64}`)
        .digest('base64url');
      expect(sig).toBe(expectedSig);

      const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        role: string;
        rider_id: string;
        nitosi_role: string;
      };
      expect(claims.role).toBe('authenticated');
      expect(claims.rider_id).toBe(sadiqRiderId);
      expect(claims.nitosi_role).toBe('RIDER');
    } finally {
      if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
      else delete process.env.SUPABASE_URL;
      if (prevAnon !== undefined) process.env.SUPABASE_ANON_KEY = prevAnon;
      else delete process.env.SUPABASE_ANON_KEY;
      if (prevSecret !== undefined) process.env.SUPABASE_JWT_SECRET = prevSecret;
      else delete process.env.SUPABASE_JWT_SECRET;
    }
  });

  it('8. Secures Vercel cron dispatch-tick, closes SSE cleanly in serverless mode, and serves manifest fallback', async () => {
    const prevCronSecret = process.env.CRON_SECRET;
    const prevVercel = process.env.VERCEL;
    process.env.CRON_SECRET = 'test-vercel-cron-secret-value-2026';

    try {
      // Unauthenticated request rejected (401)
      const unauthCron = await api('/api/cron/dispatch-tick');
      expect(unauthCron.status).toBe(401);

      // Customer role rejected (403)
      const custCron = await api('/api/cron/dispatch-tick', { token: customerToken });
      expect(custCron.status).toBe(403);

      // Wrong CRON_SECRET rejected (401)
      const badSecretCron = await api('/api/cron/dispatch-tick', {
        headers: { Authorization: 'Bearer wrong-secret-value' },
      });
      expect(badSecretCron.status).toBe(401);

      // Valid CRON_SECRET Bearer executes dispatch tick (200)
      const validCron = await api<{ ok: boolean; executedAt: string }>('/api/cron/dispatch-tick', {
        headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` },
      });
      expect(validCron.status).toBe(200);
      expect(validCron.data.ok).toBe(true);
      expect(typeof validCron.data.executedAt).toBe('string');

      // Admin session also authorized (200)
      const adminCron = await api<{ ok: boolean }>('/api/cron/dispatch-tick', {
        token: adminToken,
      });
      expect(adminCron.status).toBe(200);
      expect(adminCron.data.ok).toBe(true);

      // Serverless SSE closes immediately with mode = serverless_poll
      process.env.VERCEL = '1';
      const sseRes = await api<string>('/api/realtime/stream?channels=ops:dispatch', {
        token: adminToken,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
      expect(sseRes.data).toContain('"mode":"serverless_poll"');

      // Manifest endpoint returns valid JSON even inside serverless bundle without disk manifest
      const manifestRes = await api<{ short_name: string }>('/manifest.webmanifest');
      expect(manifestRes.status).toBe(200);
      expect(manifestRes.data.short_name).toBe('Nítòsí Ops');
    } finally {
      if (prevCronSecret !== undefined) process.env.CRON_SECRET = prevCronSecret;
      else delete process.env.CRON_SECRET;
      if (prevVercel !== undefined) process.env.VERCEL = prevVercel;
      else delete process.env.VERCEL;
    }
  });

  it('9. Supports simplified rider signup (name, phone, email, password + binary vehicle photo) through admin approval', async () => {
    const restoreOtp = installTestOtpCapture();
    let tobiToken = '';
    try {
      // Register with minimal personal fields only (omitting residentialAddress, plateNumber, emergency contact)
      const simpleReg = await api<{ requiresEmailVerification: boolean }>('/api/rider/register', {
        method: 'POST',
        body: {
          fullName: 'Tobi Adebisi',
          email: 'rider.tobi.simple@nitosi.ng',
          phone: '+234 807 611 2094',
          password: 'SimpleRider2026!',
          vehicleType: 'MOTORCYCLE',
        },
      });
      expect(simpleReg.status).toBe(201);
      tobiToken = (await verifyTestEmailOtp(baseUrl, 'rider.tobi.simple@nitosi.ng')).token;
    } finally {
      restoreOtp();
    }
    const me = await fetchRiderMeForTest(baseUrl, tobiToken);
    expect(me.rider.verificationStatus).toBe('NOT_SUBMITTED');
    expect(me.rider.vehicleType).toBe('MOTORCYCLE');
    const tobiRiderId = me.rider.id;

    // Cannot submit verification or go online without a vehicle photograph
    const noPhotoSubmit = await api('/api/rider/verification/submit', {
      method: 'POST',
      token: tobiToken,
    });
    expect(noPhotoSubmit.status).toBe(400);

    const unapprovedOnline = await api('/api/rider/availability/online', {
      method: 'POST',
      token: tobiToken,
      body: { locationPermissionGranted: true, latitude: 7.775, longitude: 4.552, accuracyMeters: 12 },
    });
    expect(unapprovedOnline.status).toBe(403);

    // Binary upload mirroring mobile XMLHttpRequest upload
    const binaryUpload = await api<{ document: { id: string; sizeBytes: number } }>(
      '/api/rider/verification/vehicle-photo',
      {
        method: 'POST',
        token: tobiToken,
        headers: {
          'Content-Type': 'image/png',
          'X-Filename': encodeURIComponent('motorcycle-simplified.png'),
        },
        body: Buffer.from(VALID_PNG_BASE64, 'base64'),
      },
    );
    expect(binaryUpload.status).toBe(201);
    const docId = binaryUpload.data.document.id;
    expect(binaryUpload.data.document.sizeBytes).toBeGreaterThan(0);

    // Submit transitions to PENDING_REVIEW (never auto-approved)
    const submitRes = await api<{ rider: { verificationStatus: string } }>('/api/rider/verification/submit', {
      method: 'POST',
      token: tobiToken,
    });
    expect(submitRes.status).toBe(200);
    expect(submitRes.data.rider.verificationStatus).toBe('PENDING_REVIEW');

    // Authorized rider & admin can fetch photo; unrelated customer gets 403
    const riderPhoto = await api(`/api/rider/verification-photos/${docId}`, { token: tobiToken });
    expect(riderPhoto.status).toBe(200);

    const custPhoto = await api(`/api/rider/verification-photos/${docId}`, { token: customerToken });
    expect(custPhoto.status).toBe(403);

    const adminPhoto = await api(`/api/admin/riders/${tobiRiderId}/documents/${docId}`, { token: adminToken });
    expect(adminPhoto.status).toBe(200);

    // Admin rejects with clear reason -> rider sees REJECTED & resubmits
    const rejectRes = await api<{ rider: { verificationStatus: string; rejectionReason: string } }>(
      `/api/admin/riders/${tobiRiderId}/review`,
      {
        method: 'POST',
        token: adminToken,
        body: { decision: 'REJECTED', reason: 'Motorcycle front frame is cut off; retake in daylight.' },
      },
    );
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.data.rider.verificationStatus).toBe('REJECTED');

    const resubUpload = await api('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: tobiToken,
      headers: {
        'Content-Type': 'image/png',
        'X-Filename': encodeURIComponent('motorcycle-resubmitted.png'),
      },
      body: Buffer.from(VALID_PNG_BASE64, 'base64'),
    });
    expect(resubUpload.status).toBe(201);

    const resubmit = await api<{ rider: { verificationStatus: string } }>('/api/rider/verification/submit', {
      method: 'POST',
      token: tobiToken,
    });
    expect(resubmit.status).toBe(200);
    expect(resubmit.data.rider.verificationStatus).toBe('PENDING_REVIEW');

    // Admin approves -> rider is APPROVED and can go online
    const approveRes = await api<{ rider: { verificationStatus: string } }>(
      `/api/admin/riders/${tobiRiderId}/review`,
      {
        method: 'POST',
        token: adminToken,
        body: { decision: 'APPROVED', reason: 'Simplified onboarding motorcycle photo clearly verified.' },
      },
    );
    expect(approveRes.status).toBe(200);
    expect(approveRes.data.rider.verificationStatus).toBe('APPROVED');

    const nowOnline = await api<{ rider: { availabilityStatus: string } }>('/api/rider/availability/online', {
      method: 'POST',
      token: tobiToken,
      body: { locationPermissionGranted: true, latitude: 7.775, longitude: 4.552, accuracyMeters: 12 },
    });
    expect(nowOnline.status).toBe(200);
    expect(nowOnline.data.rider.availabilityStatus).toBe('ONLINE');
  });

  it('10. Expands dispatch search radius via DISPATCH_MAX_RADIUS_KM (e.g. 100km for out-of-city testing) and keeps 10km default when unset', async () => {
    const db = getDb();
    await db.execute("UPDATE rider_profiles SET availability_status = 'OFFLINE', operational_state = 'OFFLINE'");

    const tunde = await login('rider.tunde@nitosi.ng', 'NitosiRider2026!');
    // Put Tunde ~84km southwest of Osogbo (Ibadan coordinates: 7.3775, 3.9470)
    const farOnline = await api('/api/rider/availability/online', {
      method: 'POST',
      token: tunde.token,
      body: { locationPermissionGranted: true, latitude: 7.3775, longitude: 3.947, accuracyMeters: 12 },
    });
    expect(farOnline.status).toBe(200);

    const merchantRow = await db.queryOne<{ id: string }>(
      "SELECT id FROM businesses WHERE slug = 'oluyole-care-pharmacy-oke-fia' LIMIT 1",
    );
    const custRow = await db.queryOne<{ id: string }>("SELECT id FROM users WHERE email = 'ada.customer@nitosi.ng'");
    const orderId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    await db.execute(
      `INSERT INTO orders (
         id, order_number, order_category, customer_id, business_id, fulfilment_method,
         delivery_area, delivery_address, delivery_instructions,
         requires_pharmacist_confirmation, requires_prescription_validation, prescription_verified,
         subtotal_kobo, delivery_fee_kobo, service_fee_kobo, total_kobo,
         status, payment_status, payment_provider, payment_reference, created_at, updated_at
       ) VALUES ($1, 'ORD-RADIUS-100KM', 'RESTAURANT', $2, $3, 'DELIVERY', 'Oke-Fia', '10 Gbongan Rd', 'Call on arrival', FALSE, FALSE, FALSE, 500000, 75000, 12500, 587500, 'READY_FOR_DISPATCH', 'PAID', 'FLUTTERWAVE', 'FLW-RADIUS-01', $4, $4)`,
      [orderId, custRow!.id, merchantRow!.id, nowIso],
    );

    const prevRadiusEnv = process.env.DISPATCH_MAX_RADIUS_KM;
    try {
      delete process.env.DISPATCH_MAX_RADIUS_KM;
      const defaultCycle = await dispatchOrderWave(orderId);
      expect(defaultCycle.status).toBe('ESCALATED_TO_OPS');
      expect(defaultCycle.currentRadiusMeters).toBe(10_000);

      process.env.DISPATCH_MAX_RADIUS_KM = '100';
      const expandedCycle = await dispatchOrderWave(orderId, { forceWave: 1 });
      expect(expandedCycle.status).toBe('SEARCHING');
      expect(expandedCycle.currentRadiusMeters).toBe(100_000);
      expect(expandedCycle.candidatesSnapshot.some((c) => c.riderName === 'Tunde Adeyemi' && c.eligible)).toBe(true);
    } finally {
      if (prevRadiusEnv !== undefined) process.env.DISPATCH_MAX_RADIUS_KM = prevRadiusEnv;
      else delete process.env.DISPATCH_MAX_RADIUS_KM;
    }
  });
});

