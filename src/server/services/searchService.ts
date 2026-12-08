import { getDb, toBool, toInt, toIso, toIsoOrNull, toNum } from '../db/client';
import { AppError } from '../middleware/errorHandler';
import type {
  AvailabilityConfidence,
  BusinessHour,
  BusinessSummary,
  BusinessType,
  MenuItemRecord,
  PaginatedBusinessesResponse,
  PharmacyProductItem,
  ProductListingStatus,
  ProductRegulatoryClassification,
  UniversalSearchResults,
  VerificationStatus,
} from '../../shared/types';
import { trackAnalyticsEvent } from './analyticsService';

export const DEFAULT_DISCOVERY_LIMIT = 5;
export const MAX_DISCOVERY_LIMIT = 20;

function getLagosNowParts(): { dayOfWeek: number; currentHHMM: string } {
  // Africa/Lagos (WAT = UTC+1)
  const lagosNow = new Date(Date.now() + 60 * 60 * 1000);
  const dayOfWeek = lagosNow.getUTCDay();
  const hh = String(lagosNow.getUTCHours()).padStart(2, '0');
  const mm = String(lagosNow.getUTCMinutes()).padStart(2, '0');
  return { dayOfWeek, currentHHMM: `${hh}:${mm}` };
}

function computeIsOpenNow(hours: BusinessHour[], hoursVerified: boolean): boolean {
  if (!hoursVerified || hours.length === 0) return false;
  const { dayOfWeek, currentHHMM } = getLagosNowParts();
  const today = hours.find((h) => h.dayOfWeek === dayOfWeek);
  if (!today || today.isClosed) return false;
  return currentHHMM >= today.openTime && currentHHMM <= today.closeTime;
}

async function loadHoursForBusinessIds(businessIds: string[]): Promise<Map<string, BusinessHour[]>> {
  const result = new Map<string, BusinessHour[]>();
  if (businessIds.length === 0) return result;
  const db = getDb();
  const rowsRes = await db.query<{
    business_id: string;
    day_of_week: number;
    open_time: string;
    close_time: string;
    is_closed: boolean | number;
  }>(
    `SELECT business_id, day_of_week, open_time, close_time, is_closed
     FROM business_hours
     WHERE business_id = ANY($1::text[])
     ORDER BY day_of_week ASC`,
    [businessIds],
  );

  for (const r of rowsRes.rows) {
    const list = result.get(r.business_id) || [];
    list.push({
      dayOfWeek: toInt(r.day_of_week),
      openTime: r.open_time,
      closeTime: r.close_time,
      isClosed: toBool(r.is_closed),
    });
    result.set(r.business_id, list);
  }
  return result;
}

function mapBusinessRow(row: Record<string, unknown>, hoursMap: Map<string, BusinessHour[]>): BusinessSummary {
  const id = String(row.id);
  const hoursVerified = toBool(row.hours_verified);
  const hours = hoursMap.get(id) || [];
  return {
    id,
    organisationId: String(row.organisation_id),
    slug: String(row.slug),
    name: String(row.name),
    type: row.type as BusinessType,
    categoryLabel: String(row.category_label),
    tagline: String(row.tagline),
    description: String(row.description),
    verificationStatus: row.verification_status as VerificationStatus,
    pcnLicenseRef: row.pcn_license_ref ? String(row.pcn_license_ref) : null,
    superintendentPharmacist: row.superintendent_pharmacist ? String(row.superintendent_pharmacist) : null,
    area: String(row.area),
    address: String(row.address),
    landmark: String(row.landmark || ''),
    latitude: toNum(row.latitude),
    longitude: toNum(row.longitude),
    phone: String(row.phone),
    email: String(row.email),
    heroImageUrl: String(row.hero_image_url),
    isFeatured: toBool(row.is_featured),
    isDemo: toBool(row.is_demo),
    hoursVerified,
    isOpenNow: computeIsOpenNow(hours, hoursVerified),
    hours,
    averageResponseMinutes:
      row.average_response_minutes !== null && row.average_response_minutes !== undefined
        ? toInt(row.average_response_minutes)
        : null,
    createdAt: toIso(row.created_at),
  };
}

export function isDemoDiscoveryVisible(): boolean {
  const showFlag = process.env.NITOSI_SHOW_DEMO?.trim().toLowerCase();
  if (showFlag === 'true') return true;
  if (showFlag === 'false') return false;
  return process.env.NODE_ENV !== 'production';
}

export function mapPharmacyProductRow(
  p: Record<string, unknown>,
  biz: {
    id: string;
    name: string;
    slug: string;
    area: string;
    verificationStatus: VerificationStatus;
  },
): PharmacyProductItem {
  return {
    id: String(p.id),
    businessId: biz.id,
    businessName: biz.name,
    businessSlug: biz.slug,
    businessArea: biz.area,
    businessVerificationStatus: biz.verificationStatus,
    name: String(p.name),
    brand: String(p.brand || ''),
    genericName: String(p.generic_name || ''),
    description: String(p.description || ''),
    imageUrl: p.image_url ? String(p.image_url) : null,
    strengthOrPack: String(p.strength_or_pack),
    category: String(p.category),
    requiresPharmacistReview: toBool(p.requires_pharmacist_review),
    requiresPrescription: toBool(p.requires_prescription),
    regulatoryClassification: (p.regulatory_classification || 'NOT_APPROVED') as ProductRegulatoryClassification,
    listingStatus: (p.listing_status || 'PENDING_ADMIN_APPROVAL') as ProductListingStatus,
    availabilityConfidence: p.availability_confidence as AvailabilityConfidence,
    indicativePriceKobo:
      p.indicative_price_kobo !== null && p.indicative_price_kobo !== undefined
        ? toInt(p.indicative_price_kobo)
        : null,
    stockQuantity: toInt(p.stock_quantity, 0),
    lastConfirmedAt: toIsoOrNull(p.last_confirmed_at),
    notes: p.notes ? String(p.notes) : null,
  };
}

export async function isPharmacyCheckoutEnabled(): Promise<boolean> {
  const db = getDb();
  const row = await db.queryOne<{ value: string }>(
    "SELECT value FROM system_configurations WHERE key = 'pharmacy_online_checkout_enabled' LIMIT 1",
  );
  return row?.value === 'true';
}

interface DiscoveryCursor {
  d: number; // 0 (false) or 1 (true)
  c: string; // created_at ISO string
  i: string; // business id tie-breaker
}

function encodeCursor(cursor: DiscoveryCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): DiscoveryCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<DiscoveryCursor>;
    if (
      (parsed.d !== 0 && parsed.d !== 1) ||
      typeof parsed.c !== 'string' ||
      !parsed.c ||
      typeof parsed.i !== 'string' ||
      !parsed.i
    ) {
      throw new Error('Malformed cursor fields');
    }
    return { d: parsed.d, c: parsed.c, i: parsed.i };
  } catch {
    throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor.');
  }
}

export async function listBusinessesPaginated(filters?: {
  type?: BusinessType;
  area?: string;
  verifiedOnly?: boolean;
  openNowOnly?: boolean;
  limit?: number;
  cursor?: string | null;
}): Promise<PaginatedBusinessesResponse> {
  const db = getDb();
  const rawLimit =
    typeof filters?.limit === 'number' && Number.isFinite(filters.limit)
      ? Math.trunc(filters.limit)
      : DEFAULT_DISCOVERY_LIMIT;
  const limit = Math.min(MAX_DISCOVERY_LIMIT, Math.max(1, rawLimit));

  const clauses: string[] = ["b.verification_status = 'VERIFIED'"];
  const params: unknown[] = [];
  const pushParam = (val: unknown): string => {
    params.push(val);
    return `$${params.length}`;
  };

  if (!isDemoDiscoveryVisible()) {
    clauses.push('b.is_demo = FALSE');
  }
  if (filters?.type) {
    clauses.push(`b.type = ${pushParam(filters.type)}`);
  }
  if (filters?.area && filters.area !== 'All Osogbo') {
    clauses.push(`b.area = ${pushParam(filters.area)}`);
  }
  if (filters?.openNowOnly) {
    const { dayOfWeek, currentHHMM } = getLagosNowParts();
    const pDay = pushParam(dayOfWeek);
    const pOpen = pushParam(currentHHMM);
    const pClose = pushParam(currentHHMM);
    clauses.push(
      `b.hours_verified = TRUE AND EXISTS (
        SELECT 1 FROM business_hours bh
        WHERE bh.business_id = b.id
          AND bh.day_of_week = ${pDay}
          AND bh.is_closed = FALSE
          AND bh.open_time <= ${pOpen}
          AND bh.close_time >= ${pClose}
      )`,
    );
  }

  if (filters?.cursor) {
    const cur = decodeCursor(filters.cursor);
    const curDemoBool = cur.d === 1;
    const pDemo = pushParam(curDemoBool);
    const pCreated = pushParam(cur.c);
    const pId = pushParam(cur.i);
    clauses.push(
      `(b.is_demo > ${pDemo} OR (b.is_demo = ${pDemo} AND (b.created_at < ${pCreated}::timestamptz OR (b.created_at = ${pCreated}::timestamptz AND b.id < ${pId}))))`,
    );
  }

  const pLimit = pushParam(limit + 1);
  const whereSql = `WHERE ${clauses.join(' AND ')}`;
  const rowsRes = await db.query(
    `SELECT b.id, b.organisation_id, b.slug, b.name, b.type, b.category_label, b.tagline, b.description,
            b.verification_status, b.pcn_license_ref, b.superintendent_pharmacist,
            b.area, b.address, b.landmark, b.latitude, b.longitude, b.phone, b.email, b.hero_image_url,
            b.is_featured, b.is_demo, b.hours_verified, b.average_response_minutes, b.created_at
     FROM businesses b
     ${whereSql}
     ORDER BY b.is_demo ASC, b.created_at DESC, b.id DESC
     LIMIT ${pLimit}`,
    params,
  );

  const hasMore = rowsRes.rows.length > limit;
  const pageRows = hasMore ? rowsRes.rows.slice(0, limit) : rowsRes.rows;
  const hoursMap = await loadHoursForBusinessIds(pageRows.map((r) => String(r.id)));
  const businesses = pageRows.map((r) => mapBusinessRow(r, hoursMap));

  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? encodeCursor({
          d: toBool(lastRow.is_demo) ? 1 : 0,
          c: toIso(lastRow.created_at),
          i: String(lastRow.id),
        })
      : null;

  return {
    businesses,
    nextCursor,
    hasMore,
  };
}

export async function listBusinesses(filters?: {
  type?: BusinessType;
  area?: string;
  verifiedOnly?: boolean;
  openNowOnly?: boolean;
  includeSuspended?: boolean;
  includeUnverified?: boolean;
  includeDemo?: boolean;
}): Promise<BusinessSummary[]> {
  const db = getDb();
  const clauses: string[] = [];
  const params: unknown[] = [];
  const pushParam = (val: unknown): string => {
    params.push(val);
    return `$${params.length}`;
  };

  if (!filters?.includeUnverified) {
    clauses.push("verification_status = 'VERIFIED'");
  } else if (!filters?.includeSuspended) {
    clauses.push("verification_status != 'SUSPENDED'");
  }
  if (!filters?.includeDemo && !isDemoDiscoveryVisible()) {
    clauses.push('is_demo = FALSE');
  }
  if (filters?.type) {
    clauses.push(`type = ${pushParam(filters.type)}`);
  }
  if (filters?.area && filters.area !== 'All Osogbo') {
    clauses.push(`area = ${pushParam(filters.area)}`);
  }
  if (filters?.verifiedOnly) {
    clauses.push("verification_status = 'VERIFIED'");
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rowsRes = await db.query(
    `SELECT * FROM businesses ${whereSql}
     ORDER BY is_demo ASC,
              CASE WHEN verification_status = 'VERIFIED' THEN 0 ELSE 1 END,
              created_at DESC,
              id DESC`,
    params,
  );

  const hoursMap = await loadHoursForBusinessIds(rowsRes.rows.map((r) => String(r.id)));
  const mapped = rowsRes.rows.map((r) => mapBusinessRow(r, hoursMap));

  if (filters?.openNowOnly) {
    return mapped.filter((b) => b.hoursVerified && b.isOpenNow);
  }
  return mapped;
}

export async function getBusinessBySlugOrId(
  slugOrId: string,
  options?: { includeUnverified?: boolean },
): Promise<{
  business: BusinessSummary;
  pharmacyProducts: PharmacyProductItem[];
  menuItems: MenuItemRecord[];
  pharmacyCheckoutEnabled: boolean;
} | null> {
  const db = getDb();
  const extraClauses: string[] = [];
  if (!options?.includeUnverified) {
    extraClauses.push("verification_status = 'VERIFIED'");
    if (!isDemoDiscoveryVisible()) {
      extraClauses.push('is_demo = FALSE');
    }
  }
  const extraSql = extraClauses.length > 0 ? `AND ${extraClauses.join(' AND ')}` : '';
  const row = await db.queryOne(
    `SELECT * FROM businesses WHERE (slug = $1 OR id = $2) ${extraSql} LIMIT 1`,
    [slugOrId, slugOrId],
  );

  if (!row) return null;
  const hoursMap = await loadHoursForBusinessIds([String(row.id)]);
  const business = mapBusinessRow(row, hoursMap);

  const productRes = await db.query(
    'SELECT * FROM pharmacy_products WHERE business_id = $1 ORDER BY availability_confidence ASC, name ASC',
    [business.id],
  );
  const pharmacyProducts: PharmacyProductItem[] = productRes.rows.map((p) => mapPharmacyProductRow(p, business));

  const menuRes = await db.query(
    'SELECT * FROM menu_items WHERE business_id = $1 ORDER BY menu_category ASC, name ASC',
    [business.id],
  );
  const menuItems: MenuItemRecord[] = menuRes.rows.map((m) => ({
    id: String(m.id),
    businessId: business.id,
    menuCategory: String(m.menu_category),
    name: String(m.name),
    description: String(m.description),
    priceKobo: toInt(m.price_kobo),
    prepTimeMinutes: toInt(m.prep_time_minutes),
    isAvailable: toBool(m.is_available),
    dietaryNote: m.dietary_note ? String(m.dietary_note) : null,
    imageUrl: m.image_url ? String(m.image_url) : null,
  }));

  return {
    business,
    pharmacyProducts,
    menuItems,
    pharmacyCheckoutEnabled: await isPharmacyCheckoutEnabled(),
  };
}

export async function universalSearch(params: {
  query: string;
  area?: string;
  category?: BusinessType | 'ALL';
  verifiedOnly?: boolean;
  openNowOnly?: boolean;
  actorRole?: string | null;
}): Promise<UniversalSearchResults> {
  const db = getDb();
  const q = params.query.trim();
  await trackAnalyticsEvent('universal_search', params.actorRole ?? null, {
    hasQuery: q.length > 0,
    area: params.area || 'All Osogbo',
    category: params.category || 'ALL',
  });

  const allBusinesses = await listBusinesses({
    area: params.area,
    verifiedOnly: true,
    openNowOnly: params.openNowOnly,
  });

  const allowedBizIds = allBusinesses.map((b) => b.id);
  const bizById = new Map(allBusinesses.map((b) => [b.id, b]));

  let matchedBizIds = new Set<string>();
  let pharmacyProducts: PharmacyProductItem[] = [];
  let menuItems: (MenuItemRecord & {
    businessName: string;
    businessSlug: string;
    businessArea: string;
    businessVerificationStatus?: VerificationStatus;
  })[] = [];

  if (allowedBizIds.length === 0) {
    return {
      query: q,
      pharmacyCheckoutEnabled: await isPharmacyCheckoutEnabled(),
      pharmacies: [],
      pharmacyProducts: [],
      restaurants: [],
      menuItems: [],
      localBusinesses: [],
    };
  }

  if (!q) {
    for (const b of allBusinesses) matchedBizIds.add(b.id);
  } else {
    const likePattern = `%${q}%`;
    const bizMatchRes = await db.query<{ id: string }>(
      `SELECT id FROM businesses
       WHERE id = ANY($1::text[])
         AND (
           to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(category_label, '') || ' ' || coalesce(tagline, '') || ' ' || coalesce(area, ''))
             @@ websearch_to_tsquery('simple', $2)
           OR name ILIKE $3
           OR category_label ILIKE $3
           OR tagline ILIKE $3
           OR area ILIKE $3
           OR similarity(name, $2) >= 0.25
           OR similarity(category_label, $2) >= 0.28
         )
       ORDER BY similarity(name, $2) DESC`,
      [allowedBizIds, q, likePattern],
    );
    matchedBizIds = new Set(bizMatchRes.rows.map((r) => r.id));
  }

  const pharmacies =
    params.category && params.category !== 'ALL' && params.category !== 'PHARMACY'
      ? []
      : allBusinesses.filter((b) => b.type === 'PHARMACY' && matchedBizIds.has(b.id));

  const restaurants =
    params.category && params.category !== 'ALL' && params.category !== 'RESTAURANT'
      ? []
      : allBusinesses.filter((b) => b.type === 'RESTAURANT' && matchedBizIds.has(b.id));

  const localBusinesses =
    params.category && params.category !== 'ALL' && params.category !== 'LOCAL_BUSINESS'
      ? []
      : allBusinesses.filter((b) => b.type === 'LOCAL_BUSINESS' && matchedBizIds.has(b.id));

  if (!params.category || params.category === 'ALL' || params.category === 'PHARMACY') {
    const prodRes = q
      ? await db.query(
          `SELECT * FROM pharmacy_products
           WHERE business_id = ANY($1::text[])
             AND (
               to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(brand, '') || ' ' || coalesce(generic_name, '') || ' ' || coalesce(category, ''))
                 @@ websearch_to_tsquery('simple', $2)
               OR name ILIKE $3
               OR brand ILIKE $3
               OR generic_name ILIKE $3
               OR category ILIKE $3
               OR similarity(name, $2) >= 0.25
               OR similarity(generic_name, $2) >= 0.25
             )
           ORDER BY GREATEST(similarity(name, $2), similarity(generic_name, $2)) DESC, name ASC`,
          [allowedBizIds, q, `%${q}%`],
        )
      : await db.query(
          'SELECT * FROM pharmacy_products WHERE business_id = ANY($1::text[]) ORDER BY name ASC',
          [allowedBizIds],
        );

    pharmacyProducts = prodRes.rows
      .filter((p) => bizById.has(String(p.business_id)))
      .map((p) => {
        const b = bizById.get(String(p.business_id))!;
        return mapPharmacyProductRow(p, b);
      })
      .sort((a, b) => {
        const bizA = bizById.get(a.businessId);
        const bizB = bizById.get(b.businessId);
        if (bizA && bizB && bizA.isDemo !== bizB.isDemo) return bizA.isDemo ? 1 : -1;
        return a.name.localeCompare(b.name);
      });
  }

  if (!params.category || params.category === 'ALL' || params.category === 'RESTAURANT') {
    const menuRes = q
      ? await db.query(
          `SELECT * FROM menu_items
           WHERE business_id = ANY($1::text[])
             AND (
               to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(menu_category, '') || ' ' || coalesce(description, ''))
                 @@ websearch_to_tsquery('simple', $2)
               OR name ILIKE $3
               OR menu_category ILIKE $3
               OR description ILIKE $3
               OR similarity(name, $2) >= 0.25
             )
           ORDER BY similarity(name, $2) DESC, name ASC`,
          [allowedBizIds, q, `%${q}%`],
        )
      : await db.query(
          'SELECT * FROM menu_items WHERE business_id = ANY($1::text[]) ORDER BY name ASC',
          [allowedBizIds],
        );

    menuItems = menuRes.rows
      .filter((m) => bizById.has(String(m.business_id)))
      .map((m) => {
        const b = bizById.get(String(m.business_id))!;
        return {
          id: String(m.id),
          businessId: b.id,
          businessName: b.name,
          businessSlug: b.slug,
          businessArea: b.area,
          businessVerificationStatus: b.verificationStatus,
          menuCategory: String(m.menu_category),
          name: String(m.name),
          description: String(m.description),
          priceKobo: toInt(m.price_kobo),
          prepTimeMinutes: toInt(m.prep_time_minutes),
          isAvailable: toBool(m.is_available),
          dietaryNote: m.dietary_note ? String(m.dietary_note) : null,
          imageUrl: m.image_url ? String(m.image_url) : null,
        };
      })
      .sort((a, b) => {
        const bizA = bizById.get(a.businessId);
        const bizB = bizById.get(b.businessId);
        if (bizA && bizB && bizA.isDemo !== bizB.isDemo) return bizA.isDemo ? 1 : -1;
        return a.name.localeCompare(b.name);
      });
  }

  return {
    query: q,
    pharmacyCheckoutEnabled: await isPharmacyCheckoutEnabled(),
    pharmacies,
    pharmacyProducts,
    restaurants,
    menuItems,
    localBusinesses,
  };
}
