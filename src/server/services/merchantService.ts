import crypto from 'node:crypto';
import { getDb, withTransaction } from '../db/client';
import type {
  AuthUser,
  AvailabilityConfidence,
  BusinessHour,
  BusinessSummary,
  BusinessVerificationRecord,
  MenuItemRecord,
  PharmacyProductItem,
  VerificationPhotoRecord,
  VerificationStatus,
} from '../../shared/types';
import { ForbiddenError, NotFoundError } from '../middleware/errorHandler';
import { getBusinessBySlugOrId, mapPharmacyProductRow } from './searchService';
import { getMerchantVerificationWorkspace } from './verificationService';
import { recordAuditLogSafe } from './adminService';

export async function getMerchantBusiness(organisationId: string): Promise<{
  business: BusinessSummary;
  pharmacyProducts: PharmacyProductItem[];
  menuItems: MenuItemRecord[];
  verification: {
    verificationStatus: VerificationStatus;
    latestVerification: BusinessVerificationRecord | null;
    draftPhotos: VerificationPhotoRecord[];
  };
  analytics: {
    totalEnquiries: number;
    confirmedEnquiries: number;
    pendingEnquiries: number;
    totalOrders: number;
    revenueKobo: number;
  };
}> {
  const db = getDb();
  const row = await db.queryOne<{ id: string }>(
    'SELECT id FROM businesses WHERE organisation_id = $1 LIMIT 1',
    [organisationId],
  );

  if (!row) throw new NotFoundError('No business profile found for your organisation.');
  const details = await getBusinessBySlugOrId(row.id, { includeUnverified: true });
  if (!details) throw new NotFoundError('Business profile unavailable.');

  const enqStats = await db.queryOne<{ total: number; confirmed: number | null; pending: number | null }>(
    `SELECT COUNT(*)::int AS total,
            COALESCE(SUM(CASE WHEN status = 'CONFIRMED_AVAILABLE' THEN 1 ELSE 0 END), 0)::int AS confirmed,
            COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0)::int AS pending
     FROM availability_enquiries WHERE business_id = $1`,
    [row.id],
  );

  const ordStats = await db.queryOne<{ total: number; revenue: number | string }>(
    `SELECT COUNT(*)::int AS total,
            COALESCE(SUM(CASE WHEN payment_status = 'PAID' THEN subtotal_kobo ELSE 0 END), 0)::bigint AS revenue
     FROM orders WHERE business_id = $1`,
    [row.id],
  );

  const verification = await getMerchantVerificationWorkspace(organisationId);

  return {
    business: details.business,
    pharmacyProducts: details.pharmacyProducts,
    menuItems: details.menuItems,
    verification,
    analytics: {
      totalEnquiries: Number(enqStats?.total ?? 0),
      confirmedEnquiries: Number(enqStats?.confirmed ?? 0),
      pendingEnquiries: Number(enqStats?.pending ?? 0),
      totalOrders: Number(ordStats?.total ?? 0),
      revenueKobo: Number(ordStats?.revenue ?? 0),
    },
  };
}

export async function updateMerchantBusinessProfile(
  organisationId: string,
  input: {
    tagline: string;
    description: string;
    phone: string;
    address: string;
    landmark: string;
    area: string;
  },
): Promise<BusinessSummary> {
  const nowIso = new Date().toISOString();
  const bizId = await withTransaction(async (tx) => {
    const biz = await tx.queryOne<{ id: string }>(
      'SELECT id FROM businesses WHERE organisation_id = $1 LIMIT 1',
      [organisationId],
    );
    if (!biz) throw new NotFoundError('Business not found.');

    await tx.execute(
      `UPDATE businesses
       SET tagline = $1, description = $2, phone = $3, address = $4, landmark = $5, area = $6, updated_at = $7
       WHERE id = $8`,
      [input.tagline, input.description, input.phone, input.address, input.landmark, input.area, nowIso, biz.id],
    );

    return biz.id;
  });

  return (await getBusinessBySlugOrId(bizId, { includeUnverified: true }))!.business;
}

export async function updateMerchantBusinessHours(
  organisationId: string,
  hours: BusinessHour[],
): Promise<BusinessSummary> {
  const bizId = await withTransaction(async (tx) => {
    const biz = await tx.queryOne<{ id: string }>(
      'SELECT id FROM businesses WHERE organisation_id = $1 LIMIT 1',
      [organisationId],
    );
    if (!biz) throw new NotFoundError('Business not found.');

    for (const h of hours) {
      await tx.execute(
        `INSERT INTO business_hours (id, business_id, day_of_week, open_time, close_time, is_closed)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT(business_id, day_of_week) DO UPDATE SET
           open_time = excluded.open_time,
           close_time = excluded.close_time,
           is_closed = excluded.is_closed`,
        [crypto.randomUUID(), biz.id, h.dayOfWeek, h.openTime, h.closeTime, Boolean(h.isClosed)],
      );
    }
    await tx.execute('UPDATE businesses SET hours_verified = TRUE, updated_at = $1 WHERE id = $2', [
      new Date().toISOString(),
      biz.id,
    ]);
    return biz.id;
  });
  return (await getBusinessBySlugOrId(bizId, { includeUnverified: true }))!.business;
}

export async function upsertMerchantPharmacyProduct(
  organisationId: string,
  input: {
    name: string;
    brand?: string;
    genericName: string;
    description?: string;
    strengthOrPack: string;
    category: string;
    requiresPharmacistReview: boolean;
    availabilityConfidence: AvailabilityConfidence;
    indicativePriceNaira?: number | null;
    stockQuantity?: number;
    notes: string;
  },
  actor?: AuthUser,
  requestId?: string,
): Promise<PharmacyProductItem> {
  const nowIso = new Date().toISOString();
  const product = await withTransaction(async (tx) => {
    const biz = await tx.queryOne<{
      id: string;
      name: string;
      slug: string;
      area: string;
      type: string;
      verification_status: string;
    }>(
      'SELECT id, name, slug, area, type, verification_status FROM businesses WHERE organisation_id = $1 LIMIT 1',
      [organisationId],
    );

    if (!biz) throw new NotFoundError('Business not found.');
    if (biz.type !== 'PHARMACY') {
      throw new ForbiddenError('Only pharmacy accounts may manage pharmaceutical catalogue entries.');
    }

    const id = crypto.randomUUID();
    const priceKobo =
      typeof input.indicativePriceNaira === 'number' ? Math.round(input.indicativePriceNaira * 100) : null;
    const confirmedAt =
      input.availabilityConfidence === 'PROVIDER_CONFIRMED' || input.availabilityConfidence === 'UNAVAILABLE'
        ? nowIso
        : null;
    const stockQty = typeof input.stockQuantity === 'number' ? Math.max(0, input.stockQuantity) : 10;

    await tx.execute(
      `INSERT INTO pharmacy_products (
        id, business_id, name, brand, generic_name, description, image_url,
        strength_or_pack, category, requires_pharmacist_review, requires_prescription,
        regulatory_classification, listing_status, availability_confidence,
        indicative_price_kobo, stock_quantity, last_confirmed_at, notes, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE, 'NOT_APPROVED', 'PENDING_ADMIN_APPROVAL', $11, $12, $13, $14, $15, $16, $17)`,
      [
        id,
        biz.id,
        input.name,
        input.brand || '',
        input.genericName,
        input.description || input.notes || '',
        '/images/pharm_alafia_counter.jpg',
        input.strengthOrPack,
        input.category,
        Boolean(input.requiresPharmacistReview),
        input.availabilityConfidence,
        priceKobo,
        stockQty,
        confirmedAt,
        input.notes,
        nowIso,
        nowIso,
      ],
    );

    const row = (await tx.queryOne('SELECT * FROM pharmacy_products WHERE id = $1', [id]))!;
    return mapPharmacyProductRow(row, {
      id: biz.id,
      name: biz.name,
      slug: biz.slug,
      area: biz.area,
      verificationStatus: biz.verification_status as BusinessSummary['verificationStatus'],
    });
  });

  await recordAuditLogSafe({
    actor: actor ?? null,
    actorId: actor?.id || organisationId,
    actorRole: actor?.role || 'MERCHANT_OWNER',
    action: 'PRODUCT_CREATED',
    entityType: 'PHARMACY_PRODUCT',
    entityId: product.id,
    requestId,
    details: `Created pharmacy product ${product.name}`,
  });

  return product;
}

export async function updatePharmacyProductConfidence(
  organisationId: string,
  productId: string,
  confidence: AvailabilityConfidence,
  stockQuantity?: number,
  actor?: AuthUser,
  requestId?: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  await withTransaction(async (tx) => {
    const row = await tx.queryOne<{ id: string; organisation_id: string }>(
      `SELECT p.id, b.organisation_id
       FROM pharmacy_products p
       JOIN businesses b ON b.id = p.business_id
       WHERE p.id = $1 LIMIT 1`,
      [productId],
    );
    if (!row) throw new NotFoundError('Product not found.');
    if (row.organisation_id !== organisationId) throw new ForbiddenError('Tenant access denied.');

    const confirmedAt = confidence === 'PROVIDER_CONFIRMED' || confidence === 'UNAVAILABLE' ? nowIso : null;
    await tx.execute(
      `UPDATE pharmacy_products
       SET availability_confidence = $1,
           stock_quantity = COALESCE($2, stock_quantity),
           last_confirmed_at = COALESCE($3, last_confirmed_at),
           updated_at = $4
       WHERE id = $5`,
      [confidence, stockQuantity ?? null, confirmedAt, nowIso, productId],
    );
  });

  await recordAuditLogSafe({
    actor: actor ?? null,
    actorId: actor?.id || organisationId,
    actorRole: actor?.role || 'MERCHANT_OWNER',
    action: 'PRODUCT_MODIFIED',
    entityType: 'PHARMACY_PRODUCT',
    entityId: productId,
    requestId,
    details: `Updated product availability confidence to ${confidence}`,
  });
}

export async function createMerchantMenuItem(
  organisationId: string,
  input: {
    menuCategory: string;
    name: string;
    description: string;
    priceNaira: number;
    prepTimeMinutes: number;
    isAvailable: boolean;
    dietaryNote: string;
  },
  actor?: AuthUser,
  requestId?: string,
): Promise<MenuItemRecord> {
  const nowIso = new Date().toISOString();
  const item = await withTransaction(async (tx) => {
    const biz = await tx.queryOne<{ id: string; type: string }>(
      'SELECT id, type FROM businesses WHERE organisation_id = $1 LIMIT 1',
      [organisationId],
    );
    if (!biz) throw new NotFoundError('Business not found.');
    if (biz.type === 'PHARMACY') {
      throw new ForbiddenError('Pharmacies manage items through the pharmaceutical catalogue rather than food menus.');
    }

    const id = crypto.randomUUID();
    const priceKobo = Math.round(input.priceNaira * 100);
    await tx.execute(
      `INSERT INTO menu_items (
        id, business_id, menu_category, name, description, price_kobo, prep_time_minutes,
        is_available, dietary_note, image_url, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        id,
        biz.id,
        input.menuCategory,
        input.name,
        input.description,
        priceKobo,
        input.prepTimeMinutes,
        Boolean(input.isAvailable),
        input.dietaryNote || null,
        '/images/menu_jollof_goat.jpg',
        nowIso,
        nowIso,
      ],
    );

    return {
      id,
      businessId: biz.id,
      menuCategory: input.menuCategory,
      name: input.name,
      description: input.description,
      priceKobo,
      prepTimeMinutes: input.prepTimeMinutes,
      isAvailable: input.isAvailable,
      dietaryNote: input.dietaryNote || null,
      imageUrl: '/images/menu_jollof_goat.jpg',
    };
  });

  await recordAuditLogSafe({
    actor: actor ?? null,
    actorId: actor?.id || organisationId,
    actorRole: actor?.role || 'MERCHANT_OWNER',
    action: 'PRODUCT_CREATED',
    entityType: 'MENU_ITEM',
    entityId: item.id,
    requestId,
    details: `Created menu item ${item.name}`,
  });

  return item;
}

export async function toggleMenuItemAvailability(
  organisationId: string,
  menuItemId: string,
  isAvailable: boolean,
  actor?: AuthUser,
  requestId?: string,
): Promise<void> {
  await withTransaction(async (tx) => {
    const row = await tx.queryOne<{ id: string; organisation_id: string }>(
      `SELECT m.id, b.organisation_id
       FROM menu_items m
       JOIN businesses b ON b.id = m.business_id
       WHERE m.id = $1 LIMIT 1`,
      [menuItemId],
    );
    if (!row) throw new NotFoundError('Menu item not found.');
    if (row.organisation_id !== organisationId) throw new ForbiddenError('Tenant access denied.');

    await tx.execute('UPDATE menu_items SET is_available = $1, updated_at = $2 WHERE id = $3', [
      Boolean(isAvailable),
      new Date().toISOString(),
      menuItemId,
    ]);
  });

  await recordAuditLogSafe({
    actor: actor ?? null,
    actorId: actor?.id || organisationId,
    actorRole: actor?.role || 'MERCHANT_OWNER',
    action: 'PRODUCT_MODIFIED',
    entityType: 'MENU_ITEM',
    entityId: menuItemId,
    requestId,
    details: `Menu item availability set to ${isAvailable}`,
  });
}
