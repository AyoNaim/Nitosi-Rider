import crypto from 'node:crypto';
import { getDb, toBool, toInt, toIso, withTransaction } from '../db/client';
import type {
  AuthUser,
  DeliveryRecord,
  DeliveryStatus,
  FulfilmentMethod,
  OrderCategory,
  OrderItemRecord,
  OrderRecord,
  OrderStatus,
  OrderStatusHistoryRecord,
  PaymentStatus,
} from '../../shared/types';
import { calculateOrderTotalsKobo, canTransitionOrder } from '../../shared/stateMachines';
import { ConflictError, extractPgErrorDetails, ForbiddenError, NotFoundError } from '../middleware/errorHandler';
import { createNotificationSafe } from './jobScheduler';
import { dispatchOrderWave } from './dispatchService';
import { trackAnalyticsEvent } from './analyticsService';
import { isPharmacyCheckoutEnabled } from './searchService';
import { inspectGatewayCredential } from '../config/env';
import { canUseSandboxPaymentFallback, generatePaymentReference } from './paymentService';
import { recordAuditLogSafe } from './adminService';
import { emitStructuredLog } from '../middleware/requestLogger';

export async function hydrateOrders(orderRows: Record<string, unknown>[]): Promise<OrderRecord[]> {
  if (orderRows.length === 0) return [];
  const db = getDb();
  const orderIds = orderRows.map((o) => String(o.id));

  const [itemsRes, historyRes, deliveryRes] = await Promise.all([
    db.query('SELECT * FROM order_items WHERE order_id = ANY($1::text[])', [orderIds]),
    db.query('SELECT * FROM order_status_history WHERE order_id = ANY($1::text[]) ORDER BY created_at ASC', [orderIds]),
    db.query(
      `SELECT d.*,
              COALESCE(rp.full_name, p.name, 'Nítòsí Rider') AS partner_name,
              COALESCE(rp.phone, p.phone, '') AS partner_phone
       FROM delivery_requests d
       LEFT JOIN delivery_partners p ON p.id = d.partner_id
       LEFT JOIN rider_profiles rp ON rp.id = d.rider_id
       WHERE d.order_id = ANY($1::text[])`,
      [orderIds],
    ),
  ]);

  const itemsMap = new Map<string, OrderItemRecord[]>();
  for (const i of itemsRes.rows) {
    const oid = String(i.order_id);
    const list = itemsMap.get(oid) || [];
    list.push({
      id: String(i.id),
      menuItemId: i.menu_item_id ? String(i.menu_item_id) : null,
      pharmacyProductId: i.pharmacy_product_id ? String(i.pharmacy_product_id) : null,
      itemName: String(i.item_name),
      unitPriceKobo: toInt(i.unit_price_kobo),
      quantity: toInt(i.quantity),
      lineTotalKobo: toInt(i.line_total_kobo),
    });
    itemsMap.set(oid, list);
  }

  const historyMap = new Map<string, OrderStatusHistoryRecord[]>();
  for (const h of historyRes.rows) {
    const oid = String(h.order_id);
    const list = historyMap.get(oid) || [];
    list.push({
      id: String(h.id),
      status: h.status as OrderStatus,
      note: String(h.note || ''),
      actorName: String(h.actor_name),
      createdAt: toIso(h.created_at),
    });
    historyMap.set(oid, list);
  }

  const deliveryMap = new Map<string, DeliveryRecord>();
  for (const dRow of deliveryRes.rows) {
    deliveryMap.set(String(dRow.order_id), {
      id: String(dRow.id),
      riderId: dRow.rider_id ? String(dRow.rider_id) : null,
      partnerName: String(dRow.partner_name),
      partnerPhone: String(dRow.partner_phone),
      status: dRow.status as DeliveryStatus,
      estimatedMinutes: toInt(dRow.estimated_minutes),
      isApproachingDestination: toBool(dRow.is_approaching_destination),
      proofNote: dRow.proof_note ? String(dRow.proof_note) : null,
      issueReport: dRow.issue_report ? String(dRow.issue_report) : null,
      updatedAt: toIso(dRow.updated_at),
    });
  }

  return orderRows.map((o) => {
    const orderId = String(o.id);
    return {
      id: orderId,
      orderNumber: String(o.order_number),
      orderCategory: (o.order_category || 'RESTAURANT') as OrderCategory,
      orderChannel: o.order_channel === 'USSD' ? 'USSD' : 'WEB',
      customerId: String(o.customer_id),
      customerName: String(o.customer_name),
      customerPhone: String(o.customer_phone),
      businessId: String(o.business_id),
      businessName: String(o.business_name),
      businessSlug: String(o.business_slug),
      businessPhone: String(o.business_phone || ''),
      businessArea: String(o.business_area || o.delivery_area),
      fulfilmentMethod: o.fulfilment_method as FulfilmentMethod,
      deliveryArea: String(o.delivery_area),
      deliveryAddress: String(o.delivery_address),
      deliveryInstructions: String(o.delivery_instructions || ''),
      requiresPharmacistConfirmation: toBool(o.requires_pharmacist_confirmation),
      requiresPrescriptionValidation: toBool(o.requires_prescription_validation),
      prescriptionReference: o.prescription_reference ? String(o.prescription_reference) : null,
      prescriptionVerified: toBool(o.prescription_verified),
      subtotalKobo: toInt(o.subtotal_kobo),
      deliveryFeeKobo: toInt(o.delivery_fee_kobo),
      serviceFeeKobo: toInt(o.service_fee_kobo),
      totalKobo: toInt(o.total_kobo),
      status: o.status as OrderStatus,
      paymentStatus: o.payment_status as PaymentStatus,
      paymentProvider: o.payment_provider as 'FLUTTERWAVE' | 'PAYSTACK',
      paymentReference: String(o.payment_reference),
      isDemo: toBool(o.is_demo),
      createdAt: toIso(o.created_at),
      updatedAt: toIso(o.updated_at),
      items: itemsMap.get(orderId) || [],
      history: historyMap.get(orderId) || [],
      delivery: deliveryMap.get(orderId) || null,
    };
  });
}

export async function createOrder(
  customer: AuthUser,
  input: {
    businessId: string;
    fulfilmentMethod: FulfilmentMethod;
    deliveryArea: string;
    deliveryAddress: string;
    deliveryInstructions: string;
    prescriptionReference?: string;
    customerPhone?: string;
    idempotencyKey?: string;
    intentId?: string;
    orderChannel?: 'WEB' | 'USSD';
    ussdSessionId?: string | null;
    paymentProvider: 'FLUTTERWAVE' | 'PAYSTACK';
    items: { menuItemId?: string; pharmacyProductId?: string; quantity: number }[];
  },
  requestId?: string,
): Promise<OrderRecord> {
  const nowIso = new Date().toISOString();
  const orderId = crypto.randomUUID();
  const orderNumber = `ORD-OSG-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const paymentReference = generatePaymentReference(input.paymentProvider);
  const businessId = input.businessId.trim();
  if (!businessId) {
    throw new ConflictError('Business identifier is required.');
  }
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const intentId = input.intentId?.trim() || null;
  const orderChannel = input.orderChannel === 'USSD' ? 'USSD' : 'WEB';
  const ussdSessionId = input.ussdSessionId?.trim() || null;

  const pharmacyCheckoutEnabled = await isPharmacyCheckoutEnabled();

  const { row, wasExisting } = await withTransaction(async (tx) => {
    if (idempotencyKey) {
      const existingByKey = await tx.queryOne(
        `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
                b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
         FROM orders o
         JOIN users u ON u.id = o.customer_id
         JOIN businesses b ON b.id = o.business_id
         WHERE o.customer_id = $1 AND o.idempotency_key = $2 LIMIT 1`,
        [customer.id, idempotencyKey],
      );
      if (existingByKey) {
        return { row: existingByKey, wasExisting: true };
      }
    }

    if (intentId) {
      const intentRow = await tx.queryOne<{
        id: string;
        user_id: string | null;
        consumed_order_id: string | null;
      }>('SELECT id, user_id, consumed_order_id FROM purchase_intents WHERE id = $1 LIMIT 1', [intentId]);
      if (intentRow) {
        if (intentRow.user_id && intentRow.user_id !== customer.id) {
          throw new ForbiddenError('Cannot place order using another customer’s saved selection.');
        }
        if (intentRow.consumed_order_id) {
          const consumedOrder = await tx.queryOne(
            `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
                    b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
             FROM orders o
             JOIN users u ON u.id = o.customer_id
             JOIN businesses b ON b.id = o.business_id
             WHERE o.id = $1 LIMIT 1`,
            [intentRow.consumed_order_id],
          );
          if (consumedOrder) {
            return { row: consumedOrder, wasExisting: true };
          }
        }
      }
    }

    if (input.customerPhone && input.customerPhone.trim().length >= 10) {
      await tx.execute('UPDATE users SET phone = $1, updated_at = $2 WHERE id = $3', [
        input.customerPhone.trim(),
        nowIso,
        customer.id,
      ]);
    }

    const biz = await tx.queryOne<{
      id: string;
      name: string;
      organisation_id: string;
      type: string;
      verification_status: string;
    }>('SELECT id, name, organisation_id, type, verification_status FROM businesses WHERE id = $1 LIMIT 1', [
      businessId,
    ]);

    if (!biz) throw new NotFoundError('Business not found.');
    if (biz.verification_status === 'SUSPENDED') {
      throw new ConflictError('This business is currently suspended.');
    }

    const isPharmacy = biz.type === 'PHARMACY';
    const orderCategory: OrderCategory = isPharmacy ? 'PHARMACY' : 'RESTAURANT';

    let requiresPharmacistConfirmation = false;
    let requiresPrescriptionValidation = false;
    let initialStatus: OrderStatus = 'PENDING';
    const prescriptionRef = input.prescriptionReference?.trim() || null;

    const resolvedItems: {
      menuItemId: string | null;
      pharmacyProductId: string | null;
      itemName: string;
      unitPriceKobo: number;
      quantity: number;
      lineTotalKobo: number;
    }[] = [];

    if (isPharmacy) {
      if (!pharmacyCheckoutEnabled) {
        throw new ForbiddenError(
          'Online pharmaceutical ordering is currently disabled under Nítòsí regulatory configuration. Please submit an availability enquiry to the pharmacy instead.',
        );
      }
      if (biz.verification_status !== 'VERIFIED') {
        throw new ForbiddenError(
          'Only verified licensed pharmacies may accept online pharmaceutical orders. Submit an availability enquiry instead.',
        );
      }

      for (const reqItem of input.items) {
        if (!Number.isInteger(reqItem.quantity) || reqItem.quantity < 1 || reqItem.quantity > 25) {
          throw new ConflictError('Item quantity must be a whole number between 1 and 25.');
        }
        const pharmacyProductId = reqItem.pharmacyProductId?.trim() || '';
        if (!pharmacyProductId) {
          throw new ConflictError('Pharmacy orders must reference valid pharmacy products.');
        }
        const p = await tx.queryOne<{
          id: string;
          name: string;
          strength_or_pack: string;
          indicative_price_kobo: number | null;
          stock_quantity: number;
          availability_confidence: string;
          requires_pharmacist_review: boolean | number;
          requires_prescription: boolean | number;
          regulatory_classification: string;
          listing_status: string;
        }>(
          `SELECT id, name, strength_or_pack, indicative_price_kobo, stock_quantity,
                  availability_confidence, requires_pharmacist_review, requires_prescription,
                  regulatory_classification, listing_status
           FROM pharmacy_products
           WHERE id = $1 AND business_id = $2 LIMIT 1`,
          [pharmacyProductId, biz.id],
        );

        if (!p) {
          throw new NotFoundError(`Pharmacy product ${pharmacyProductId} does not belong to ${biz.name}.`);
        }
        if (p.regulatory_classification === 'PROHIBITED_CONTROLLED') {
          throw new ForbiddenError(
            `${p.name} is a controlled substance and is strictly prohibited from online sale or delivery.`,
          );
        }
        if (p.regulatory_classification === 'NOT_APPROVED' || p.listing_status !== 'ACTIVE') {
          throw new ForbiddenError(
            `${p.name} has not received administrative approval for online pharmaceutical ordering.`,
          );
        }
        const stockQty = toInt(p.stock_quantity);
        if (p.availability_confidence === 'UNAVAILABLE' || stockQty < reqItem.quantity) {
          throw new ConflictError(`${p.name} does not have sufficient confirmed stock (${stockQty} available).`);
        }
        const unitPrice = p.indicative_price_kobo !== null ? toInt(p.indicative_price_kobo) : 0;
        if (unitPrice <= 0) {
          throw new ConflictError(`${p.name} requires an availability quote before ordering.`);
        }

        if (toBool(p.requires_prescription) || p.regulatory_classification === 'REQUIRES_PRESCRIPTION') {
          requiresPrescriptionValidation = true;
        }
        if (
          toBool(p.requires_pharmacist_review) ||
          p.regulatory_classification === 'REQUIRES_PHARMACIST_REVIEW' ||
          p.availability_confidence === 'AWAITING_CONFIRMATION'
        ) {
          requiresPharmacistConfirmation = true;
        }

        const stockUpdate = await tx.execute(
          'UPDATE pharmacy_products SET stock_quantity = stock_quantity - $1, updated_at = $2 WHERE id = $3 AND stock_quantity >= $4',
          [reqItem.quantity, nowIso, p.id, reqItem.quantity],
        );
        if (stockUpdate.rowCount === 0) {
          throw new ConflictError(`${p.name} just ran out of available stock.`);
        }

        resolvedItems.push({
          menuItemId: null,
          pharmacyProductId: p.id,
          itemName: `${p.name} (${p.strength_or_pack})`,
          unitPriceKobo: unitPrice,
          quantity: reqItem.quantity,
          lineTotalKobo: unitPrice * reqItem.quantity,
        });
      }

      if (requiresPrescriptionValidation && (!prescriptionRef || prescriptionRef.length < 4)) {
        throw new ConflictError(
          'A prescription reference from your prescribing clinician is required to order prescription-only medicines.',
        );
      }

      if (requiresPrescriptionValidation) {
        initialStatus = 'AWAITING_PRESCRIPTION_VERIFICATION';
      } else if (requiresPharmacistConfirmation) {
        initialStatus = 'AWAITING_PHARMACY_CONFIRMATION';
      }
    } else {
      for (const reqItem of input.items) {
        if (!Number.isInteger(reqItem.quantity) || reqItem.quantity < 1 || reqItem.quantity > 25) {
          throw new ConflictError('Item quantity must be a whole number between 1 and 25.');
        }
        const menuItemId = reqItem.menuItemId?.trim() || '';
        if (!menuItemId) {
          throw new ConflictError('Menu orders must reference valid menu items.');
        }
        const m = await tx.queryOne<{
          id: string;
          name: string;
          price_kobo: number;
          is_available: boolean | number;
        }>('SELECT id, name, price_kobo, is_available FROM menu_items WHERE id = $1 AND business_id = $2 LIMIT 1', [
          menuItemId,
          biz.id,
        ]);
        if (!m) throw new NotFoundError(`Menu item ${menuItemId} does not belong to ${biz.name}.`);
        if (!toBool(m.is_available)) throw new ConflictError(`${m.name} is currently marked unavailable.`);

        const unitPrice = toInt(m.price_kobo);
        resolvedItems.push({
          menuItemId: m.id,
          pharmacyProductId: null,
          itemName: m.name,
          unitPriceKobo: unitPrice,
          quantity: reqItem.quantity,
          lineTotalKobo: unitPrice * reqItem.quantity,
        });
      }
    }

    const totals = calculateOrderTotalsKobo({
      lineItems: resolvedItems.map((i) => ({ unitPriceKobo: i.unitPriceKobo, quantity: i.quantity })),
      fulfilmentMethod: input.fulfilmentMethod,
      deliveryArea: input.deliveryArea,
    });

    await tx.execute(
      `INSERT INTO orders (
        id, order_number, order_category, order_channel, ussd_session_id,
        customer_id, business_id, fulfilment_method,
        delivery_area, delivery_address, delivery_instructions,
        requires_pharmacist_confirmation, requires_prescription_validation,
        prescription_reference, prescription_verified,
        subtotal_kobo, delivery_fee_kobo, service_fee_kobo, total_kobo,
        status, payment_status, payment_provider, payment_reference, idempotency_key,
        created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, FALSE, $15, $16, $17, $18, $19, 'PENDING', $20, $21, $22, $23, $24)`,
      [
        orderId,
        orderNumber,
        orderCategory,
        orderChannel,
        ussdSessionId,
        customer.id,
        biz.id,
        input.fulfilmentMethod,
        input.deliveryArea,
        input.deliveryAddress,
        input.deliveryInstructions,
        requiresPharmacistConfirmation,
        requiresPrescriptionValidation,
        prescriptionRef,
        totals.subtotalKobo,
        totals.deliveryFeeKobo,
        totals.serviceFeeKobo,
        totals.totalKobo,
        initialStatus,
        input.paymentProvider,
        paymentReference,
        idempotencyKey,
        nowIso,
        nowIso,
      ],
    );

    if (intentId) {
      await tx.execute(
        'UPDATE purchase_intents SET user_id = $1, consumed_order_id = $2, consumed_at = $3, updated_at = $4 WHERE id = $5',
        [customer.id, orderId, nowIso, nowIso, intentId],
      );
    }

    for (const item of resolvedItems) {
      await tx.execute(
        'INSERT INTO order_items (id, order_id, menu_item_id, pharmacy_product_id, item_name, unit_price_kobo, quantity, line_total_kobo) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [
          crypto.randomUUID(),
          orderId,
          item.menuItemId,
          item.pharmacyProductId,
          item.itemName,
          item.unitPriceKobo,
          item.quantity,
          item.lineTotalKobo,
        ],
      );
    }

    const initialNote = isPharmacy
      ? requiresPrescriptionValidation
        ? 'Lovely! Your pharmacy order is in and queued for pharmacist prescription verification.'
        : requiresPharmacistConfirmation
          ? 'Lovely! Your pharmacy order is in and awaiting pharmacist shelf confirmation.'
          : 'Lovely! Your pharmacy order is in and awaiting payment confirmation.'
      : 'Lovely! Your order is in and awaiting payment verification.';

    await tx.execute(
      'INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [crypto.randomUUID(), orderId, initialStatus, initialNote, customer.fullName, nowIso],
    );

    const initialCred = inspectGatewayCredential(input.paymentProvider);
    const initialPaymentMode: 'LIVE' | 'SANDBOX' =
      canUseSandboxPaymentFallback() && !initialCred.configured ? 'SANDBOX' : 'LIVE';

    await tx.execute(
      `INSERT INTO payments (id, order_id, provider, reference, amount_kobo, currency, status, payment_mode, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'NGN', 'PENDING', $6, $7, $8)`,
      [
        crypto.randomUUID(),
        orderId,
        input.paymentProvider,
        paymentReference,
        totals.totalKobo,
        initialPaymentMode,
        nowIso,
        nowIso,
      ],
    );

    const fullRow = (await tx.queryOne(
      `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
              b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
       FROM orders o
       JOIN users u ON u.id = o.customer_id
       JOIN businesses b ON b.id = o.business_id
       WHERE o.id = $1`,
      [orderId],
    ))!;

    return { row: fullRow, wasExisting: false };
  });

  const order = (await hydrateOrders([row]))[0];

  if (!wasExisting) {
    await trackAnalyticsEvent('order_created', customer.role, {
      orderCategory: order.orderCategory,
      fulfilmentMethod: input.fulfilmentMethod,
      totalKobo: order.totalKobo,
    });
    await recordAuditLogSafe({
      actor: customer,
      action: 'ORDER_CREATED',
      entityType: 'ORDER',
      entityId: order.id,
      requestId,
      details: `Order ${order.orderNumber} (${order.orderCategory}) created for ${order.businessName}`,
      metadata: { orderNumber: order.orderNumber, totalKobo: order.totalKobo },
    });
  }

  return order;
}

export const createRestaurantOrder = createOrder;

export async function listCustomerOrders(customerId: string): Promise<OrderRecord[]> {
  const db = getDb();
  const rowsRes = await db.query(
    `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
            b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
     FROM orders o
     JOIN users u ON u.id = o.customer_id
     JOIN businesses b ON b.id = o.business_id
     WHERE o.customer_id = $1
     ORDER BY o.created_at DESC`,
    [customerId],
  );
  return hydrateOrders(rowsRes.rows);
}

export async function listMerchantOrders(organisationId: string): Promise<OrderRecord[]> {
  const db = getDb();
  const rowsRes = await db.query(
    `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
            b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
     FROM orders o
     JOIN users u ON u.id = o.customer_id
     JOIN businesses b ON b.id = o.business_id
     WHERE b.organisation_id = $1
     ORDER BY CASE WHEN o.status IN (
       'PENDING','AWAITING_PHARMACY_CONFIRMATION','AWAITING_PRESCRIPTION_VERIFICATION',
       'ACCEPTED','PREPARING','READY','READY_FOR_COLLECTION','READY_FOR_DISPATCH','OUT_FOR_DELIVERY'
     ) THEN 0 ELSE 1 END, o.created_at DESC`,
    [organisationId],
  );
  return hydrateOrders(rowsRes.rows);
}

export async function transitionMerchantOrderStatus(
  merchantUser: AuthUser,
  organisationId: string,
  orderId: string,
  nextStatus: OrderStatus,
  note: string,
  options?: { verifyPrescription?: boolean; requestId?: string },
): Promise<OrderRecord> {
  const nowIso = new Date().toISOString();

  const { fullRow, prevStatus, customerId, orderNumber, businessName, shouldDispatchRider } = await withTransaction(async (tx) => {
    const row = await tx.queryOne<{
      id: string;
      order_number: string;
      order_category: OrderCategory;
      customer_id: string;
      status: OrderStatus;
      payment_status: PaymentStatus;
      fulfilment_method: FulfilmentMethod;
      delivery_area: string;
      requires_prescription_validation: boolean | number;
      prescription_verified: boolean | number;
      organisation_id: string;
      business_name: string;
    }>(
      `SELECT o.id, o.order_number, o.order_category, o.customer_id, o.status, o.payment_status,
              o.fulfilment_method, o.delivery_area, o.requires_prescription_validation, o.prescription_verified,
              b.organisation_id, b.name AS business_name
       FROM orders o
       JOIN businesses b ON b.id = o.business_id
       WHERE o.id = $1 LIMIT 1`,
      [orderId],
    );

    if (!row) throw new NotFoundError('Order not found.');
    if (row.organisation_id !== organisationId) {
      throw new ForbiddenError('Cannot update another business’s order.');
    }
    if (!canTransitionOrder(row.status, nextStatus)) {
      throw new ConflictError(`Order cannot transition from ${row.status} to ${nextStatus}.`);
    }
    if (nextStatus === 'ACCEPTED' && row.payment_status !== 'PAID') {
      throw new ConflictError('Cannot accept order before payment is verified server-side.');
    }
    if (
      row.status === 'AWAITING_PRESCRIPTION_VERIFICATION' &&
      nextStatus === 'ACCEPTED' &&
      !options?.verifyPrescription
    ) {
      throw new ConflictError(
        'A pharmacist must explicitly verify the customer’s prescription before accepting this order.',
      );
    }
    if (nextStatus === 'REJECTED' && (!note || note.trim().length < 3)) {
      throw new ConflictError('Provide a short reason when declining an order.');
    }

    const markPrescriptionVerified = Boolean(options?.verifyPrescription) || toBool(row.prescription_verified);

    await tx.execute('UPDATE orders SET status = $1, prescription_verified = $2, updated_at = $3 WHERE id = $4', [
      nextStatus,
      markPrescriptionVerified,
      nowIso,
      orderId,
    ]);

    if (row.order_category === 'PHARMACY' && (nextStatus === 'REJECTED' || nextStatus === 'CANCELLED')) {
      const itemsRes = await tx.query<{ pharmacy_product_id: string; quantity: number }>(
        'SELECT pharmacy_product_id, quantity FROM order_items WHERE order_id = $1 AND pharmacy_product_id IS NOT NULL',
        [orderId],
      );
      for (const item of itemsRes.rows) {
        await tx.execute('UPDATE pharmacy_products SET stock_quantity = stock_quantity + $1, updated_at = $2 WHERE id = $3', [
          toInt(item.quantity),
          nowIso,
          item.pharmacy_product_id,
        ]);
      }
    }

    await tx.execute(
      'INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [
        crypto.randomUUID(),
        orderId,
        nextStatus,
        note || `Status updated to ${nextStatus.replace(/_/g, ' ').toLowerCase()}`,
        merchantUser.fullName,
        nowIso,
      ],
    );

    if (nextStatus === 'OUT_FOR_DELIVERY') {
      await tx.execute("UPDATE delivery_requests SET status = 'IN_TRANSIT', updated_at = $1 WHERE order_id = $2", [
        nowIso,
        orderId,
      ]);
    }
    if (nextStatus === 'DELIVERED') {
      await tx.execute(
        "UPDATE delivery_requests SET status = 'DELIVERED', is_approaching_destination = FALSE, proof_note = COALESCE(proof_note, 'Delivered! Handed to recipient.'), updated_at = $1 WHERE order_id = $2",
        [nowIso, orderId],
      );
    }

    const updatedRow = (await tx.queryOne(
      `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
              b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
       FROM orders o
       JOIN users u ON u.id = o.customer_id
       JOIN businesses b ON b.id = o.business_id
       WHERE o.id = $1`,
      [orderId],
    ))!;

    return {
      fullRow: updatedRow,
      prevStatus: row.status,
      customerId: row.customer_id,
      orderNumber: row.order_number,
      businessName: row.business_name,
      shouldDispatchRider:
        (nextStatus === 'READY' || nextStatus === 'READY_FOR_DISPATCH') && row.fulfilment_method === 'DELIVERY',
    };
  });

  if (fullRow && shouldDispatchRider) {
    emitStructuredLog('info', 'order_ready_trigger_dispatch', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] Order transitioned to ${nextStatus} — starting dispatch`,
      orderId,
      orderNumber,
      nextStatus,
    });
    try {
      await dispatchOrderWave(orderId);
    } catch (err) {
      const pg = extractPgErrorDetails(err);
      emitStructuredLog('warn', 'order_ready_dispatch_deferred', {
        tag: '[DISPATCH]',
        message: `[DISPATCH] Automatic dispatch deferred or skipped`,
        orderId,
        orderNumber,
        ...(pg.code ? { dbCode: pg.code } : {}),
        ...(pg.constraint ? { constraint: pg.constraint } : {}),
        ...(pg.table ? { table: pg.table } : {}),
        ...(pg.column ? { column: pg.column } : {}),
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const friendlyMsg =
    nextStatus === 'ACCEPTED'
      ? `Good news! ${businessName} accepted your order.`
      : nextStatus === 'READY' || nextStatus === 'READY_FOR_COLLECTION' || nextStatus === 'READY_FOR_DISPATCH'
        ? `Almost there. Your order from ${businessName} is ready.`
        : nextStatus === 'OUT_FOR_DELIVERY'
          ? `Your order from ${businessName} is on its way!`
          : nextStatus === 'DELIVERED'
            ? `Delivered! Hope everything from ${businessName} helps you well.`
            : `${businessName} updated your order status to ${nextStatus.replace(/_/g, ' ').toLowerCase()}.`;

  await createNotificationSafe({
    userId: customerId,
    title: `Order ${orderNumber} update`,
    message: friendlyMsg,
    category: 'ORDER',
  });

  await recordAuditLogSafe({
    actor: merchantUser,
    action: 'ORDER_STATUS_CHANGED',
    entityType: 'ORDER',
    entityId: orderId,
    requestId: options?.requestId,
    details: `Order ${orderNumber}: ${prevStatus} -> ${nextStatus}`,
    metadata: { prevStatus, nextStatus },
  });

  return (await hydrateOrders([fullRow]))[0];
}
