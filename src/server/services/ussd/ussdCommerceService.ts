import { getDb, toInt, withTransaction } from '../../db/client';
import { calculateOrderTotalsKobo } from '../../../shared/stateMachines';
import { OSOGBO_AREAS } from '../../../shared/validation';
import { createOrder } from '../orderService';
import { createAvailabilityEnquiry } from '../pharmacyService';
import { NIGERIAN_USSD_BANKS, initializeUssdBankCharge } from '../paymentService';
import { isPharmacyCheckoutEnabled, universalSearch } from '../searchService';
import { formatAfricasTalkingResponse, maskPhoneForLog } from './africasTalkingAdapter';
import { inspectGatewayCredential } from '../../config/env';
import type {
  NormalizedUssdRequest,
  UssdActionResult,
  UssdFoodMatch,
  UssdMenuState,
  UssdOrderSummaryItem,
  UssdPharmacyMatch,
  UssdSessionContext,
} from './types';
import {
  createUssdSession,
  findCustomerIdsByNormalizedPhone,
  findOrCreateUssdCustomer,
  getCachedUssdCallbackResponse,
  getUssdSession,
  parseSessionContext,
  recordUssdCallbackResponse,
  updateUssdSession,
  type UssdSessionRow,
} from './ussdSessionManager';

const USSD_DELIVERY_AREAS = OSOGBO_AREAS.filter((a) => a !== 'All Osogbo');

function formatNairaShort(kobo: number | null | undefined): string {
  if (kobo === null || kobo === undefined) return 'Quote';
  return `N${Math.round(kobo / 100).toLocaleString('en-NG')}`;
}

function mainMenuPrompt(): { action: 'CON'; menuState: UssdMenuState; message: string } {
  return {
    action: 'CON',
    menuState: 'MAIN_MENU',
    message: 'Welcome to Nitosi Osogbo\n1. Order Food\n2. Pharmacy & Medicines\n3. Check an order',
  };
}

function bankSelectionPrompt(orderNumber: string, totalKobo: number): string {
  const bankLines = NIGERIAN_USSD_BANKS.map((b, i) => `${i + 1}. ${b.label} (${b.dialHint})`).join('\n');
  return `Order ${orderNumber} saved (Total ${formatNairaShort(totalKobo)}).\nChoose bank for USSD payment:\n${bankLines}\n0. Pay later (Main menu)`;
}

function areaSelectionPrompt(): string {
  const lines = USSD_DELIVERY_AREAS.map((area, idx) => `${idx + 1}. ${area}`).join('\n');
  return `Select Osogbo delivery area:\n${lines}`;
}

async function listCallerOrders(normalizedPhone: string): Promise<UssdOrderSummaryItem[]> {
  const db = getDb();
  const customerIds = await findCustomerIdsByNormalizedPhone(db, normalizedPhone);
  if (customerIds.length === 0) return [];

  const res = await db.query<Record<string, unknown>>(
    `SELECT o.id, o.order_number, o.status, o.payment_status, o.total_kobo,
            o.fulfilment_method, o.delivery_area, o.delivery_address,
            b.name AS business_name
     FROM orders o
     JOIN businesses b ON b.id = o.business_id
     WHERE o.customer_id = ANY($1::text[])
     ORDER BY o.created_at DESC
     LIMIT 5`,
    [customerIds],
  );

  return res.rows.map((r) => ({
    id: String(r.id),
    orderNumber: String(r.order_number),
    businessName: String(r.business_name),
    status: String(r.status),
    paymentStatus: String(r.payment_status),
    totalKobo: toInt(r.total_kobo),
    fulfilmentMethod: String(r.fulfilment_method),
    deliveryArea: String(r.delivery_area),
    deliveryAddress: String(r.delivery_address),
  }));
}

function buildFoodConfirmationMessage(ctx: UssdSessionContext): string {
  const item = ctx.selectedFood!;
  const qty = ctx.quantity || 1;
  const fulfilment = ctx.fulfilmentMethod || 'COLLECTION';
  const area = ctx.deliveryArea || 'Oke-Fia';
  const totals = calculateOrderTotalsKobo({
    lineItems: [{ unitPriceKobo: item.priceKobo, quantity: qty }],
    fulfilmentMethod: fulfilment,
    deliveryArea: area,
  });

  const placeLine =
    fulfilment === 'COLLECTION'
      ? `Pickup at ${item.businessName}`
      : `Deliver to ${ctx.deliveryAddress}, ${area}`;

  return `${qty}x ${item.itemName}\n${placeLine}\nSubtotal: ${formatNairaShort(totals.subtotalKobo)}\nDelivery: ${formatNairaShort(totals.deliveryFeeKobo)} | Fee: ${formatNairaShort(totals.serviceFeeKobo)}\nTotal: ${formatNairaShort(totals.totalKobo)}\n1. Confirm order\n2. Cancel`;
}

function buildPharmacyConfirmationMessage(ctx: UssdSessionContext): string {
  const item = ctx.selectedPharmacy!;
  const qty = ctx.quantity || 1;
  const unitPrice = item.indicativePriceKobo || 0;
  const fulfilment = ctx.fulfilmentMethod || 'COLLECTION';
  const area = ctx.deliveryArea || 'Oke-Fia';
  const totals = calculateOrderTotalsKobo({
    lineItems: [{ unitPriceKobo: unitPrice, quantity: qty }],
    fulfilmentMethod: fulfilment,
    deliveryArea: area,
  });

  const placeLine =
    fulfilment === 'COLLECTION'
      ? `Pickup at ${item.businessName}`
      : `Deliver to ${ctx.deliveryAddress}, ${area}`;
  const rxLine = ctx.prescriptionReference ? `\nRx: ${ctx.prescriptionReference}` : '';

  return `${qty}x ${item.name} (${item.strengthOrPack})${rxLine}\n${placeLine}\nSubtotal: ${formatNairaShort(totals.subtotalKobo)}\nDelivery: ${formatNairaShort(totals.deliveryFeeKobo)} | Fee: ${formatNairaShort(totals.serviceFeeKobo)}\nTotal: ${formatNairaShort(totals.totalKobo)}\n1. Confirm order\n2. Cancel`;
}

type FinalizeFn = (
  action: 'CON' | 'END',
  message: string,
  nextState: UssdMenuState,
  nextContext: UssdSessionContext,
  sessionDbId?: string,
  orderId?: string | null,
) => Promise<UssdActionResult>;

export async function handleUssdCallback(
  reqData: NormalizedUssdRequest,
  options?: { fetchFn?: typeof fetch },
): Promise<UssdActionResult> {
  // 1. Check idempotent callback replay cache first
  const cached = await getCachedUssdCallbackResponse(
    getDb(),
    reqData.provider,
    reqData.sessionId,
    reqData.inputSeq,
    reqData.rawText,
  );
  if (cached) {
    const action: 'CON' | 'END' = cached.startsWith('CON ') ? 'CON' : 'END';
    return {
      action,
      message: cached.slice(4),
      formattedBody: cached,
      sessionId: reqData.sessionId,
      orderId: null,
    };
  }

  const db = getDb();
  const existingSession = await getUssdSession(db, reqData.provider, reqData.sessionId);

  const finalize: FinalizeFn = async (
    action,
    message,
    nextState,
    nextContext,
    sessionDbId,
    orderId,
  ) => {
    const formattedBody = formatAfricasTalkingResponse(action, message);
    await withTransaction(async (txDb) => {
      if (sessionDbId) {
        await updateUssdSession(txDb, sessionDbId, {
          menuState: nextState,
          context: nextContext,
          lastInputSeq: reqData.inputSeq,
          orderId,
        });
      }
      await recordUssdCallbackResponse(
        txDb,
        reqData.provider,
        reqData.sessionId,
        reqData.inputSeq,
        reqData.rawText,
        formattedBody,
      );
    });
    return {
      action,
      message,
      formattedBody,
      sessionId: reqData.sessionId,
      orderId: orderId ?? null,
    };
  };

  // 2. Fresh dial (text === '') or unknown session state recovery
  if (!existingSession) {
    if (reqData.inputSeq > 1) {
      const msg = 'Session could not be resumed. Please dial again to start a fresh Nitosi request.';
      const formattedBody = formatAfricasTalkingResponse('END', msg);
      await withTransaction((txDb) =>
        recordUssdCallbackResponse(
          txDb,
          reqData.provider,
          reqData.sessionId,
          reqData.inputSeq,
          reqData.rawText,
          formattedBody,
        ),
      );
      return { action: 'END', message: msg, formattedBody, sessionId: reqData.sessionId };
    }

    const created = await withTransaction((txDb) =>
      createUssdSession(txDb, {
        provider: reqData.provider,
        providerSessionId: reqData.sessionId,
        phoneNumber: reqData.phoneNumberNormalized,
        serviceCode: reqData.serviceCode,
        menuState: 'MAIN_MENU',
        context: {},
        lastInputSeq: 0,
      }),
    );

    if (reqData.inputSeq === 0) {
      const menu = mainMenuPrompt();
      return finalize('CON', menu.message, 'MAIN_MENU', {}, created.id);
    }

    // Single immediate digit on first request falls through cleanly below with `created`
    return processSessionStep(created, reqData, finalize, options);
  }

  // 3. Enforce session expiration
  if (new Date(existingSession.expires_at).getTime() <= Date.now()) {
    const msg = 'Your USSD session has expired. Please dial again to continue.';
    return finalize('END', msg, 'COMPLETED_END', parseSessionContext(existingSession.context_json), existingSession.id);
  }

  if (existingSession.menu_state === 'COMPLETED_END') {
    const msg = 'This Nitosi session has ended. Please dial again to start a new request.';
    return finalize('END', msg, 'COMPLETED_END', parseSessionContext(existingSession.context_json), existingSession.id);
  }

  // 4. Ignore out-of-order / stale callback sequences safely
  if (toInt(reqData.inputSeq) < toInt(existingSession.last_input_seq)) {
    const msg = 'Outdated menu step received. Please dial again to continue cleanly.';
    return finalize('END', msg, 'COMPLETED_END', parseSessionContext(existingSession.context_json), existingSession.id);
  }

  return processSessionStep(existingSession, reqData, finalize, options);
}

async function processSessionStep(
  session: UssdSessionRow,
  reqData: NormalizedUssdRequest,
  finalize: FinalizeFn,
  options?: { fetchFn?: typeof fetch },
): Promise<UssdActionResult> {
  const db = getDb();
  const ctx = parseSessionContext(session.context_json);
  const input = reqData.latestInput;
  const maskedPhone = maskPhoneForLog(reqData.phoneNumberNormalized);

  try {
    switch (session.menu_state) {
      case 'MAIN_MENU': {
        if (input === '1') {
          return finalize('CON', 'Enter food or kitchen name (e.g. Jollof, Iyan, Suya):\n0. Main menu', 'FOOD_SEARCH', {}, session.id);
        }
        if (input === '2') {
          const checkoutOn = await isPharmacyCheckoutEnabled();
          const notice = checkoutOn
            ? 'Enter medicine or pharmacy name (e.g. Paracetamol, Coartem):\n0. Main menu'
            : 'Notice: Online medicine checkout is paused. Search to send a free shelf enquiry (0. Back):';
          return finalize('CON', notice, 'PHARMACY_SEARCH', {}, session.id);
        }
        if (input === '3') {
          const orders = await listCallerOrders(reqData.phoneNumberNormalized);
          if (orders.length === 0) {
            return finalize('END', 'No recent Nitosi orders found for your phone number.', 'COMPLETED_END', ctx, session.id);
          }
          const lines = orders
            .map((o, i) => `${i + 1}. ${o.orderNumber} (${o.status.replace(/_/g, ' ')}) ${formatNairaShort(o.totalKobo)}`)
            .join('\n');
          return finalize(
            'CON',
            `Your recent orders:\n${lines}\nReply 1-${orders.length} for details, 0. Menu`,
            'CHECK_ORDER_LIST',
            { recentOrders: orders },
            session.id,
          );
        }
        return finalize(
          'CON',
          'Invalid choice.\nWelcome to Nitosi Osogbo\n1. Order Food\n2. Pharmacy & Medicines\n3. Check an order',
          'MAIN_MENU',
          ctx,
          session.id,
        );
      }

      case 'FOOD_SEARCH': {
        if (input === '0') {
          const menu = mainMenuPrompt();
          return finalize('CON', menu.message, 'MAIN_MENU', {}, session.id);
        }
        if (input.length < 2) {
          return finalize('CON', 'Enter at least 2 letters for food or kitchen name (0. Menu):', 'FOOD_SEARCH', ctx, session.id);
        }

        const results = await universalSearch({
          query: input,
          category: 'RESTAURANT',
          verifiedOnly: true,
          actorRole: 'CUSTOMER',
        });

        const matches: UssdFoodMatch[] = results.menuItems
          .filter((m) => m.isAvailable)
          .slice(0, 5)
          .map((m) => ({
            itemId: m.id,
            businessId: m.businessId,
            businessName: m.businessName,
            itemName: m.name,
            priceKobo: m.priceKobo,
            isAvailable: m.isAvailable,
          }));

        if (matches.length === 0) {
          return finalize(
            'CON',
            `No available food matches for "${input}".\nTry another search (e.g. Jollof, Iyan, Suya) or 0. Menu:`,
            'FOOD_SEARCH',
            ctx,
            session.id,
          );
        }

        const lines = matches
          .map((m, idx) => `${idx + 1}. ${m.itemName} - ${m.businessName} (${formatNairaShort(m.priceKobo)})`)
          .join('\n');
        return finalize(
          'CON',
          `Select dish:\n${lines}\n0. Search again`,
          'FOOD_RESULTS',
          { searchQuery: input, foodMatches: matches },
          session.id,
        );
      }

      case 'FOOD_RESULTS': {
        if (input === '0') {
          return finalize('CON', 'Enter food or kitchen name (0. Menu):', 'FOOD_SEARCH', {}, session.id);
        }
        const idx = Number.parseInt(input, 10) - 1;
        const matches = ctx.foodMatches || [];
        if (!Number.isInteger(idx) || idx < 0 || idx >= matches.length) {
          return finalize(
            'CON',
            `Invalid choice. Pick 1-${matches.length} or 0 to search again:`,
            'FOOD_RESULTS',
            ctx,
            session.id,
          );
        }
        const selected = matches[idx];
        return finalize(
          'CON',
          `${selected.itemName} (${formatNairaShort(selected.priceKobo)})\nEnter quantity (1-20):`,
          'FOOD_QTY',
          { ...ctx, selectedFood: selected },
          session.id,
        );
      }

      case 'FOOD_QTY': {
        const qty = Number.parseInt(input, 10);
        if (!/^\d+$/.test(input) || qty < 1 || qty > 20) {
          return finalize('CON', 'Please enter a valid quantity between 1 and 20:', 'FOOD_QTY', ctx, session.id);
        }
        return finalize(
          'CON',
          `${qty}x ${ctx.selectedFood?.itemName}\n1. Deliver in Osogbo\n2. Self-pickup at store\n0. Cancel`,
          'FOOD_FULFILMENT',
          { ...ctx, quantity: qty },
          session.id,
        );
      }

      case 'FOOD_FULFILMENT': {
        if (input === '0') {
          const menu = mainMenuPrompt();
          return finalize('CON', menu.message, 'MAIN_MENU', {}, session.id);
        }
        if (input === '2') {
          const nextCtx: UssdSessionContext = {
            ...ctx,
            fulfilmentMethod: 'COLLECTION',
            deliveryArea: 'Oke-Fia',
            deliveryAddress: 'In-store pickup',
          };
          return finalize('CON', buildFoodConfirmationMessage(nextCtx), 'FOOD_CONFIRM', nextCtx, session.id);
        }
        if (input !== '1') {
          return finalize('CON', 'Reply 1 for Delivery, 2 for Self-pickup, or 0 for Menu:', 'FOOD_FULFILMENT', ctx, session.id);
        }

        const existingIds = await findCustomerIdsByNormalizedPhone(db, reqData.phoneNumberNormalized);
        if (existingIds.length > 0) {
          const userRow = await db.queryOne<{ saved_address: string; default_area: string }>(
            'SELECT saved_address, default_area FROM users WHERE id = $1 LIMIT 1',
            [existingIds[0]],
          );
          if (userRow?.saved_address && userRow.saved_address.trim().length >= 4) {
            const area = userRow.default_area || 'Oke-Fia';
            const addr = userRow.saved_address.trim();
            return finalize(
              'CON',
              `Use saved address?\n${addr}, ${area}\n1. Yes, use saved\n2. Enter new address`,
              'FOOD_SAVED_ADDR',
              { ...ctx, fulfilmentMethod: 'DELIVERY', deliveryArea: area, deliveryAddress: addr },
              session.id,
            );
          }
        }

        return finalize(
          'CON',
          areaSelectionPrompt(),
          'FOOD_AREA',
          { ...ctx, fulfilmentMethod: 'DELIVERY' },
          session.id,
        );
      }

      case 'FOOD_SAVED_ADDR': {
        if (input === '1') {
          return finalize('CON', buildFoodConfirmationMessage(ctx), 'FOOD_CONFIRM', ctx, session.id);
        }
        if (input === '2') {
          return finalize('CON', areaSelectionPrompt(), 'FOOD_AREA', ctx, session.id);
        }
        return finalize('CON', 'Reply 1 to use saved address or 2 to enter a new address:', 'FOOD_SAVED_ADDR', ctx, session.id);
      }

      case 'FOOD_AREA': {
        const idx = Number.parseInt(input, 10) - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= USSD_DELIVERY_AREAS.length) {
          return finalize(
            'CON',
            `Invalid area choice.\n${areaSelectionPrompt()}`,
            'FOOD_AREA',
            ctx,
            session.id,
          );
        }
        const area = USSD_DELIVERY_AREAS[idx];
        return finalize(
          'CON',
          `Area: ${area}\nEnter street & landmark in Osogbo:`,
          'FOOD_STREET',
          { ...ctx, deliveryArea: area },
          session.id,
        );
      }

      case 'FOOD_STREET': {
        if (input.length < 4) {
          return finalize('CON', 'Enter a clear street & landmark (min 4 characters):', 'FOOD_STREET', ctx, session.id);
        }
        const nextCtx: UssdSessionContext = { ...ctx, deliveryAddress: input };
        return finalize('CON', buildFoodConfirmationMessage(nextCtx), 'FOOD_CONFIRM', nextCtx, session.id);
      }

      case 'FOOD_CONFIRM': {
        if (input === '2' || input === '0') {
          return finalize('END', 'Order cancelled. Dial again anytime to use Nitosi Osogbo.', 'COMPLETED_END', ctx, session.id);
        }
        if (input !== '1') {
          return finalize('CON', `Invalid choice.\n${buildFoodConfirmationMessage(ctx)}`, 'FOOD_CONFIRM', ctx, session.id);
        }

        const selected = ctx.selectedFood;
        if (!selected) {
          return finalize('END', 'Session item missing. Please dial again.', 'COMPLETED_END', ctx, session.id);
        }

        try {
          const customer = await withTransaction((txDb) =>
            findOrCreateUssdCustomer(txDb, reqData.phoneNumberNormalized, ctx.deliveryArea || 'Oke-Fia'),
          );
          const order = await createOrder(customer, {
            businessId: selected.businessId,
            fulfilmentMethod: ctx.fulfilmentMethod || 'COLLECTION',
            deliveryArea: ctx.deliveryArea || 'Oke-Fia',
            deliveryAddress: ctx.deliveryAddress || 'In-store pickup',
            deliveryInstructions: 'Ordered via Nitosi USSD',
            customerPhone: reqData.phoneNumberNormalized,
            idempotencyKey: `ussd:${reqData.sessionId}`,
            orderChannel: 'USSD',
            ussdSessionId: session.id,
            paymentProvider: 'FLUTTERWAVE',
            items: [{ menuItemId: selected.itemId, quantity: ctx.quantity || 1 }],
          });

          const nextCtx: UssdSessionContext = {
            ...ctx,
            pendingOrderId: order.id,
            pendingOrderNumber: order.orderNumber,
            pendingOrderTotalKobo: order.totalKobo,
          };
          return finalize(
            'CON',
            bankSelectionPrompt(order.orderNumber, order.totalKobo),
            'PAYMENT_BANK_SELECT',
            nextCtx,
            session.id,
            order.id,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unable to place order.';
          return finalize('END', `Sorry (${maskedPhone}), ${msg}`, 'COMPLETED_END', ctx, session.id);
        }
      }

      case 'PHARMACY_SEARCH': {
        if (input === '0') {
          const menu = mainMenuPrompt();
          return finalize('CON', menu.message, 'MAIN_MENU', {}, session.id);
        }
        if (input.length < 2) {
          return finalize('CON', 'Enter at least 2 letters for medicine or pharmacy name (0. Menu):', 'PHARMACY_SEARCH', ctx, session.id);
        }

        const results = await universalSearch({
          query: input,
          category: 'PHARMACY',
          verifiedOnly: true,
          actorRole: 'CUSTOMER',
        });

        const matches: UssdPharmacyMatch[] = results.pharmacyProducts.slice(0, 5).map((p) => ({
          productId: p.id,
          businessId: p.businessId,
          businessName: p.businessName,
          name: p.name,
          strengthOrPack: p.strengthOrPack,
          indicativePriceKobo: p.indicativePriceKobo,
          stockQuantity: p.stockQuantity,
          regulatoryClassification: p.regulatoryClassification,
          listingStatus: p.listingStatus,
          availabilityConfidence: p.availabilityConfidence,
        }));

        if (matches.length === 0) {
          return finalize(
            'CON',
            `No pharmacy product found for "${input}".\nEnter another medicine name or 0. Menu:`,
            'PHARMACY_SEARCH',
            ctx,
            session.id,
          );
        }

        const lines = matches
          .map((p, idx) => {
            const tag =
              p.regulatoryClassification === 'PROHIBITED_CONTROLLED'
                ? 'Controlled'
                : p.regulatoryClassification === 'REQUIRES_PRESCRIPTION'
                  ? `Rx ${formatNairaShort(p.indicativePriceKobo)}`
                  : p.availabilityConfidence === 'UNAVAILABLE' || p.stockQuantity < 1
                    ? 'Enquiry'
                    : formatNairaShort(p.indicativePriceKobo);
            return `${idx + 1}. ${p.name} - ${p.businessName} (${tag})`;
          })
          .join('\n');

        return finalize(
          'CON',
          `Select medicine:\n${lines}\n0. Search again`,
          'PHARMACY_RESULTS',
          { searchQuery: input, pharmacyMatches: matches },
          session.id,
        );
      }

      case 'PHARMACY_RESULTS': {
        if (input === '0') {
          return finalize('CON', 'Enter medicine or pharmacy name (0. Menu):', 'PHARMACY_SEARCH', {}, session.id);
        }
        const idx = Number.parseInt(input, 10) - 1;
        const matches = ctx.pharmacyMatches || [];
        if (!Number.isInteger(idx) || idx < 0 || idx >= matches.length) {
          return finalize(
            'CON',
            `Invalid choice. Pick 1-${matches.length} or 0 to search again:`,
            'PHARMACY_RESULTS',
            ctx,
            session.id,
          );
        }

        const p = matches[idx];
        const liveRow = await db.queryOne<{
          regulatory_classification: string;
          listing_status: string;
          availability_confidence: string;
          stock_quantity: number;
          indicative_price_kobo: number | null;
        }>(
          'SELECT regulatory_classification, listing_status, availability_confidence, stock_quantity, indicative_price_kobo FROM pharmacy_products WHERE id = $1 LIMIT 1',
          [p.productId],
        );

        const liveReg = liveRow?.regulatory_classification || p.regulatoryClassification;
        const liveListing = liveRow?.listing_status || p.listingStatus;
        const liveConf = liveRow?.availability_confidence || p.availabilityConfidence;
        const liveStock = liveRow ? toInt(liveRow.stock_quantity) : p.stockQuantity;
        const livePrice = liveRow
          ? liveRow.indicative_price_kobo !== null
            ? toInt(liveRow.indicative_price_kobo)
            : null
          : p.indicativePriceKobo;

        if (liveReg === 'PROHIBITED_CONTROLLED') {
          return finalize(
            'CON',
            `Blocked: ${p.name} is a controlled medicine and cannot be ordered via Nitosi.\n1. Search another item\n0. Main menu`,
            'PHARMACY_SEARCH',
            {},
            session.id,
          );
        }

        const updatedProduct: UssdPharmacyMatch = {
          ...p,
          regulatoryClassification: liveReg,
          listingStatus: liveListing,
          availabilityConfidence: liveConf,
          stockQuantity: liveStock,
          indicativePriceKobo: livePrice,
        };

        const checkoutEnabled = await isPharmacyCheckoutEnabled();
        if (
          !checkoutEnabled ||
          liveReg === 'NOT_APPROVED' ||
          liveListing !== 'ACTIVE' ||
          liveConf === 'UNAVAILABLE' ||
          liveStock < 1 ||
          livePrice === null ||
          livePrice <= 0
        ) {
          return finalize(
            'CON',
            `${p.name} at ${p.businessName} requires a free pharmacist availability enquiry.\n1. Send free enquiry\n0. Main menu`,
            'PHARMACY_ENQUIRY_CONFIRM',
            { ...ctx, selectedPharmacy: updatedProduct, quantity: 1 },
            session.id,
          );
        }

        if (liveReg === 'REQUIRES_PRESCRIPTION') {
          return finalize(
            'CON',
            `${p.name} requires a doctor's prescription ref (min 4 chars).\nEnter Rx ref, or 1 for free pharmacist enquiry:`,
            'PHARMACY_RX_REF',
            { ...ctx, selectedPharmacy: updatedProduct },
            session.id,
          );
        }

        return finalize(
          'CON',
          `${p.name} (${formatNairaShort(livePrice)} each, ${liveStock} in stock)\nEnter quantity (1-20):`,
          'PHARMACY_QTY',
          { ...ctx, selectedPharmacy: updatedProduct },
          session.id,
        );
      }

      case 'PHARMACY_ENQUIRY_CONFIRM': {
        if (input === '0') {
          const menu = mainMenuPrompt();
          return finalize('CON', menu.message, 'MAIN_MENU', {}, session.id);
        }
        if (input !== '1' || !ctx.selectedPharmacy) {
          return finalize('CON', 'Reply 1 to send free enquiry or 0 for Main menu:', 'PHARMACY_ENQUIRY_CONFIRM', ctx, session.id);
        }
        const customer = await withTransaction((txDb) =>
          findOrCreateUssdCustomer(txDb, reqData.phoneNumberNormalized),
        );
        const enq = await createAvailabilityEnquiry(customer, {
          businessId: ctx.selectedPharmacy.businessId,
          pharmacyProductId: ctx.selectedPharmacy.productId,
          requestedQuery: `${ctx.selectedPharmacy.name} (${ctx.selectedPharmacy.strengthOrPack})`,
          quantityRequested: ctx.quantity || 1,
          customerNote: 'Submitted via Nitosi USSD',
          fulfilmentPreference: 'COLLECTION',
        });
        return finalize(
          'END',
          `Enquiry ${enq.referenceCode} sent to ${ctx.selectedPharmacy.businessName}. No payment taken. Pharmacist will respond via SMS.`,
          'COMPLETED_END',
          ctx,
          session.id,
        );
      }

      case 'PHARMACY_RX_REF': {
        if (input === '0') {
          const menu = mainMenuPrompt();
          return finalize('CON', menu.message, 'MAIN_MENU', {}, session.id);
        }
        if (input === '1' && ctx.selectedPharmacy) {
          const customer = await withTransaction((txDb) =>
            findOrCreateUssdCustomer(txDb, reqData.phoneNumberNormalized),
          );
          const enq = await createAvailabilityEnquiry(customer, {
            businessId: ctx.selectedPharmacy.businessId,
            pharmacyProductId: ctx.selectedPharmacy.productId,
            requestedQuery: `${ctx.selectedPharmacy.name} (Rx enquiry)`,
            quantityRequested: 1,
            customerNote: 'Rx enquiry via Nitosi USSD',
            fulfilmentPreference: 'COLLECTION',
          });
          return finalize(
            'END',
            `Pharmacist enquiry ${enq.referenceCode} sent to ${ctx.selectedPharmacy.businessName}.`,
            'COMPLETED_END',
            ctx,
            session.id,
          );
        }
        if (input.length < 4) {
          return finalize(
            'CON',
            'Rx reference too short (min 4 chars).\nEnter clinician Rx ref, or 1 to send free enquiry:',
            'PHARMACY_RX_REF',
            ctx,
            session.id,
          );
        }
        return finalize(
          'CON',
          `Rx ${input} noted for pharmacist check.\nEnter quantity (1-20):`,
          'PHARMACY_QTY',
          { ...ctx, prescriptionReference: input },
          session.id,
        );
      }

      case 'PHARMACY_QTY': {
        const qty = Number.parseInt(input, 10);
        if (!/^\d+$/.test(input) || qty < 1 || qty > 20) {
          return finalize('CON', 'Please enter a valid quantity between 1 and 20:', 'PHARMACY_QTY', ctx, session.id);
        }
        return finalize(
          'CON',
          `${qty}x ${ctx.selectedPharmacy?.name}\n1. Deliver in Osogbo\n2. Self-pickup at pharmacy\n0. Cancel`,
          'PHARMACY_FULFILMENT',
          { ...ctx, quantity: qty },
          session.id,
        );
      }

      case 'PHARMACY_FULFILMENT': {
        if (input === '0') {
          const menu = mainMenuPrompt();
          return finalize('CON', menu.message, 'MAIN_MENU', {}, session.id);
        }
        if (input === '2') {
          const nextCtx: UssdSessionContext = {
            ...ctx,
            fulfilmentMethod: 'COLLECTION',
            deliveryArea: 'Oke-Fia',
            deliveryAddress: 'Pharmacy counter pickup',
          };
          return finalize('CON', buildPharmacyConfirmationMessage(nextCtx), 'PHARMACY_CONFIRM', nextCtx, session.id);
        }
        if (input !== '1') {
          return finalize('CON', 'Reply 1 for Delivery, 2 for Pickup, or 0 for Menu:', 'PHARMACY_FULFILMENT', ctx, session.id);
        }

        const existingIds = await findCustomerIdsByNormalizedPhone(db, reqData.phoneNumberNormalized);
        if (existingIds.length > 0) {
          const userRow = await db.queryOne<{ saved_address: string; default_area: string }>(
            'SELECT saved_address, default_area FROM users WHERE id = $1 LIMIT 1',
            [existingIds[0]],
          );
          if (userRow?.saved_address && userRow.saved_address.trim().length >= 4) {
            const area = userRow.default_area || 'Oke-Fia';
            const addr = userRow.saved_address.trim();
            return finalize(
              'CON',
              `Use saved address?\n${addr}, ${area}\n1. Yes, use saved\n2. Enter new address`,
              'PHARMACY_SAVED_ADDR',
              { ...ctx, fulfilmentMethod: 'DELIVERY', deliveryArea: area, deliveryAddress: addr },
              session.id,
            );
          }
        }

        return finalize(
          'CON',
          areaSelectionPrompt(),
          'PHARMACY_AREA',
          { ...ctx, fulfilmentMethod: 'DELIVERY' },
          session.id,
        );
      }

      case 'PHARMACY_SAVED_ADDR': {
        if (input === '1') {
          return finalize('CON', buildPharmacyConfirmationMessage(ctx), 'PHARMACY_CONFIRM', ctx, session.id);
        }
        if (input === '2') {
          return finalize('CON', areaSelectionPrompt(), 'PHARMACY_AREA', ctx, session.id);
        }
        return finalize('CON', 'Reply 1 for saved address or 2 for new address:', 'PHARMACY_SAVED_ADDR', ctx, session.id);
      }

      case 'PHARMACY_AREA': {
        const idx = Number.parseInt(input, 10) - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= USSD_DELIVERY_AREAS.length) {
          return finalize('CON', `Invalid area.\n${areaSelectionPrompt()}`, 'PHARMACY_AREA', ctx, session.id);
        }
        const area = USSD_DELIVERY_AREAS[idx];
        return finalize(
          'CON',
          `Area: ${area}\nEnter street & landmark in Osogbo:`,
          'PHARMACY_STREET',
          { ...ctx, deliveryArea: area },
          session.id,
        );
      }

      case 'PHARMACY_STREET': {
        if (input.length < 4) {
          return finalize('CON', 'Enter a clear street & landmark (min 4 characters):', 'PHARMACY_STREET', ctx, session.id);
        }
        const nextCtx: UssdSessionContext = { ...ctx, deliveryAddress: input };
        return finalize('CON', buildPharmacyConfirmationMessage(nextCtx), 'PHARMACY_CONFIRM', nextCtx, session.id);
      }

      case 'PHARMACY_CONFIRM': {
        if (input === '2' || input === '0') {
          return finalize('END', 'Pharmacy order cancelled. Dial again anytime.', 'COMPLETED_END', ctx, session.id);
        }
        if (input !== '1') {
          return finalize('CON', `Invalid choice.\n${buildPharmacyConfirmationMessage(ctx)}`, 'PHARMACY_CONFIRM', ctx, session.id);
        }
        const selected = ctx.selectedPharmacy;
        if (!selected) {
          return finalize('END', 'Session product missing. Please dial again.', 'COMPLETED_END', ctx, session.id);
        }

        try {
          const customer = await withTransaction((txDb) =>
            findOrCreateUssdCustomer(txDb, reqData.phoneNumberNormalized, ctx.deliveryArea || 'Oke-Fia'),
          );
          const order = await createOrder(customer, {
            businessId: selected.businessId,
            fulfilmentMethod: ctx.fulfilmentMethod || 'COLLECTION',
            deliveryArea: ctx.deliveryArea || 'Oke-Fia',
            deliveryAddress: ctx.deliveryAddress || 'Pharmacy counter pickup',
            deliveryInstructions: 'Ordered via Nitosi USSD',
            prescriptionReference: ctx.prescriptionReference,
            customerPhone: reqData.phoneNumberNormalized,
            idempotencyKey: `ussd:${reqData.sessionId}`,
            orderChannel: 'USSD',
            ussdSessionId: session.id,
            paymentProvider: 'FLUTTERWAVE',
            items: [{ pharmacyProductId: selected.productId, quantity: ctx.quantity || 1 }],
          });

          const nextCtx: UssdSessionContext = {
            ...ctx,
            pendingOrderId: order.id,
            pendingOrderNumber: order.orderNumber,
            pendingOrderTotalKobo: order.totalKobo,
          };
          return finalize(
            'CON',
            bankSelectionPrompt(order.orderNumber, order.totalKobo),
            'PAYMENT_BANK_SELECT',
            nextCtx,
            session.id,
            order.id,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unable to place pharmacy order.';
          return finalize('END', `Order could not be placed: ${msg}`, 'COMPLETED_END', ctx, session.id);
        }
      }

      case 'PAYMENT_BANK_SELECT': {
        if (input === '0') {
          const menu = mainMenuPrompt();
          return finalize('CON', menu.message, 'MAIN_MENU', {}, session.id);
        }
        const idx = Number.parseInt(input, 10) - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= NIGERIAN_USSD_BANKS.length || !ctx.pendingOrderId) {
          return finalize(
            'CON',
            `Invalid bank choice.\n${bankSelectionPrompt(ctx.pendingOrderNumber || '', ctx.pendingOrderTotalKobo || 0)}`,
            'PAYMENT_BANK_SELECT',
            ctx,
            session.id,
          );
        }

        const bank = NIGERIAN_USSD_BANKS[idx];
        const orderRow = await db.queryOne<{ customer_id: string }>(
          'SELECT customer_id FROM orders WHERE id = $1 LIMIT 1',
          [ctx.pendingOrderId],
        );
        if (!orderRow) {
          return finalize('END', 'Order not found. Please dial again.', 'COMPLETED_END', ctx, session.id);
        }
        const userRow = await db.queryOne<{ email: string | null; full_name: string }>(
          'SELECT email, full_name FROM users WHERE id = $1 LIMIT 1',
          [orderRow.customer_id],
        );

        const isLiveGateway = inspectGatewayCredential('FLUTTERWAVE').configured;
        const hasEmail = Boolean(userRow?.email && userRow.email.includes('@'));

        if (isLiveGateway && !hasEmail) {
          return finalize(
            'CON',
            `Enter your email address for ${bank.label} USSD receipt (0. Menu):`,
            'PAYMENT_EMAIL',
            { ...ctx, pendingBankCode: bank.code },
            session.id,
          );
        }

        const charge = await initializeUssdBankCharge({
          orderId: ctx.pendingOrderId,
          customerId: orderRow.customer_id,
          bankCode: bank.code,
          customerPhone: reqData.phoneNumberNormalized,
          customerEmail: userRow?.email,
          customerName: userRow?.full_name,
          fetchFn: options?.fetchFn,
        });

        if (charge.failed) {
          return finalize(
            'END',
            `Order ${charge.orderNumber} saved (pending payment). Bank prompt failed: ${charge.bankInstruction}`,
            'COMPLETED_END',
            ctx,
            session.id,
          );
        }

        return finalize(
          'END',
          `Order ${charge.orderNumber} (${formatNairaShort(charge.amountKobo)})\n${charge.bankInstruction}\nRef: ${charge.reference}`,
          'COMPLETED_END',
          ctx,
          session.id,
        );
      }

      case 'PAYMENT_EMAIL': {
        if (input === '0') {
          const menu = mainMenuPrompt();
          return finalize('CON', menu.message, 'MAIN_MENU', {}, session.id);
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input)) {
          return finalize('CON', 'Invalid email format. Enter a valid email address (or 0 for Menu):', 'PAYMENT_EMAIL', ctx, session.id);
        }
        if (!ctx.pendingOrderId || !ctx.pendingBankCode) {
          return finalize('END', 'Session payment data missing. Please dial again.', 'COMPLETED_END', ctx, session.id);
        }
        const orderRow = await db.queryOne<{ customer_id: string }>(
          'SELECT customer_id FROM orders WHERE id = $1 LIMIT 1',
          [ctx.pendingOrderId],
        );
        if (!orderRow) {
          return finalize('END', 'Order not found.', 'COMPLETED_END', ctx, session.id);
        }
        const userRow = await db.queryOne<{ full_name: string }>(
          'SELECT full_name FROM users WHERE id = $1 LIMIT 1',
          [orderRow.customer_id],
        );

        const charge = await initializeUssdBankCharge({
          orderId: ctx.pendingOrderId,
          customerId: orderRow.customer_id,
          bankCode: ctx.pendingBankCode,
          customerPhone: reqData.phoneNumberNormalized,
          customerEmail: input,
          customerName: userRow?.full_name,
          fetchFn: options?.fetchFn,
        });

        if (charge.failed) {
          return finalize(
            'END',
            `Order ${charge.orderNumber} saved (pending payment). ${charge.bankInstruction}`,
            'COMPLETED_END',
            ctx,
            session.id,
          );
        }

        return finalize(
          'END',
          `Order ${charge.orderNumber} (${formatNairaShort(charge.amountKobo)})\n${charge.bankInstruction}\nRef: ${charge.reference}`,
          'COMPLETED_END',
          ctx,
          session.id,
        );
      }

      case 'CHECK_ORDER_LIST': {
        if (input === '0') {
          const menu = mainMenuPrompt();
          return finalize('CON', menu.message, 'MAIN_MENU', {}, session.id);
        }
        const orders = ctx.recentOrders || [];
        const idx = Number.parseInt(input, 10) - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= orders.length) {
          return finalize(
            'CON',
            `Invalid selection. Reply 1-${orders.length} or 0 for Main menu:`,
            'CHECK_ORDER_LIST',
            ctx,
            session.id,
          );
        }
        const ord = orders[idx];
        const canPay =
          ord.paymentStatus !== 'PAID' &&
          ord.paymentStatus !== 'REFUNDED' &&
          ord.status !== 'CANCELLED' &&
          ord.status !== 'REJECTED' &&
          ord.status !== 'DELIVERED';

        const summary = `${ord.orderNumber} - ${ord.businessName}\nStatus: ${ord.status.replace(/_/g, ' ')}\nPayment: ${ord.paymentStatus}\nTotal: ${formatNairaShort(ord.totalKobo)}`;
        if (canPay) {
          return finalize(
            'CON',
            `${summary}\n1. Pay now via Bank USSD\n0. Main menu`,
            'CHECK_ORDER_DETAIL',
            {
              ...ctx,
              selectedOrder: ord,
              pendingOrderId: ord.id,
              pendingOrderNumber: ord.orderNumber,
              pendingOrderTotalKobo: ord.totalKobo,
            },
            session.id,
          );
        }
        return finalize('END', summary, 'COMPLETED_END', ctx, session.id);
      }

      case 'CHECK_ORDER_DETAIL': {
        if (input === '0') {
          const menu = mainMenuPrompt();
          return finalize('CON', menu.message, 'MAIN_MENU', {}, session.id);
        }
        if (input === '1' && ctx.pendingOrderId) {
          return finalize(
            'CON',
            bankSelectionPrompt(ctx.pendingOrderNumber || '', ctx.pendingOrderTotalKobo || 0),
            'PAYMENT_BANK_SELECT',
            ctx,
            session.id,
            ctx.pendingOrderId,
          );
        }
        return finalize('CON', 'Reply 1 to pay via Bank USSD or 0 for Main menu:', 'CHECK_ORDER_DETAIL', ctx, session.id);
      }

      default: {
        return finalize(
          'END',
          'Session reset due to unrecognized menu state. Please dial again to continue.',
          'COMPLETED_END',
          ctx,
          session.id,
        );
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unexpected error.';
    return finalize('END', `Nitosi error (${maskedPhone}): ${msg}`, 'COMPLETED_END', ctx, session.id);
  }
}
