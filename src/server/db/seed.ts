import crypto from 'node:crypto';
import { getDb, type DbExecutor } from './client';
import { hashPassword } from '../middleware/auth';
import { assertSeedAllowed, isDemoDataEnabled } from '../config/demoConfig';

export function shouldSeedDemoData(): boolean {
  return isDemoDataEnabled();
}

async function ensureBaseSystemConfigAndPartners(db: DbExecutor): Promise<{ partner1Id: string; partner2Id: string }> {
  const now = new Date().toISOString();
  const configs: Array<[string, string, string]> = [
    ['enquiry_expiry_minutes', '120', 'Minutes before unanswered pharmacy availability enquiries automatically expire'],
    ['service_fee_percent', '2.5', 'Platform coordination fee percentage on eligible orders (capped at ₦450)'],
    ['active_launch_city', 'Osogbo, Osun State', 'Primary operational launch market'],
    [
      'pharmacy_online_checkout_enabled',
      isDemoDataEnabled() ? 'true' : 'false',
      'Regulatory gate (PCN Electronic Pharmacy Regulations 2026): sandbox demo enabled when true; must stay disabled in live production until PCN aggregator registration is confirmed.',
    ],
  ];

  for (const [key, value, description] of configs) {
    await db.execute(
      `INSERT INTO system_configurations (key, value, description, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (key) DO NOTHING`,
      [key, value, description, now],
    );
  }

  const existingPartners = await db.query<{ id: string }>(
    'SELECT id FROM delivery_partners ORDER BY id ASC LIMIT 2',
  );
  if (existingPartners.rows.length >= 2) {
    return { partner1Id: existingPartners.rows[0].id, partner2Id: existingPartners.rows[1].id };
  }

  const partner1Id = crypto.randomUUID();
  const partner2Id = crypto.randomUUID();
  await db.execute(
    'INSERT INTO delivery_partners (id, name, phone, zone, is_active) VALUES ($1, $2, $3, $4, TRUE) ON CONFLICT (id) DO NOTHING',
    [partner1Id, 'Osun Swift Dispatch (Central)', '+234 803 412 8890', 'Oke-Fia / Olaiya / Oja Oba'],
  );
  await db.execute(
    'INSERT INTO delivery_partners (id, name, phone, zone, is_active) VALUES ($1, $2, $3, $4, TRUE) ON CONFLICT (id) DO NOTHING',
    [partner2Id, 'Aje Express Riders', '+234 805 719 3304', 'Alekuwodo / Dada Estate / Lameco'],
  );
  return { partner1Id, partner2Id };
}

export async function rebuildSearchIndex(_db?: DbExecutor): Promise<void> {
  // Search now executes natively against PostgreSQL GIN tsvector + pg_trgm indexes
  // on businesses, pharmacy_products, and menu_items, so no separate index table sync is required.
}

export async function seedInitialData(
  executor?: DbExecutor,
  options?: { forceProduction?: boolean },
): Promise<void> {
  assertSeedAllowed(options);

  const db = executor ?? getDb();
  const { partner1Id } = await ensureBaseSystemConfigAndPartners(db);

  const countRow = await db.queryOne<{ count: number | string }>(
    'SELECT COUNT(*)::int AS count FROM businesses WHERE is_demo = TRUE',
  );
  if (Number(countRow?.count ?? 0) > 0) {
    await ensureUpgradeDemoRecords(db);
    await seedDemoRiders(db);
    return;
  }

  const now = new Date().toISOString();
  const inTwoHours = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

  await db.withTransaction(async (tx) => {
    const existingCheck = await tx.queryOne<{ count: number | string }>(
      'SELECT COUNT(*)::int AS count FROM businesses WHERE is_demo = TRUE',
    );
    if (Number(existingCheck?.count ?? 0) > 0) {
      return;
    }

    const customerId = crypto.randomUUID();
    const pharmOwner1Id = crypto.randomUUID();
    const pharmOwner2Id = crypto.randomUUID();
    const restOwner1Id = crypto.randomUUID();
    const restOwner2Id = crypto.randomUUID();

    const insertUserSql = `
      INSERT INTO users (id, email, password_hash, full_name, phone, role, default_area, saved_address, is_demo, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9, $10)
    `;

    await tx.execute(insertUserSql, [
      customerId,
      'ada.customer@nitosi.ng',
      hashPassword('CustomerDemo2026!'),
      'Adesewa Ogunleye',
      '+234 806 341 9021',
      'CUSTOMER',
      'Oke-Fia',
      'Plot 14, Gbongan Road, near Oke-Fia Roundabout, Osogbo',
      now,
      now,
    ]);

    await tx.execute(insertUserSql, [
      pharmOwner1Id,
      'pharmacist@oluyolecare.ng',
      hashPassword('MerchantDemo2026!'),
      'Pharm. Folake Oyekanmi',
      '+234 803 771 2045',
      'MERCHANT_OWNER',
      'Oke-Fia',
      '',
      now,
      now,
    ]);

    await tx.execute(insertUserSql, [
      pharmOwner2Id,
      'desk@alafiacommunal.ng',
      hashPassword('MerchantDemo2026!'),
      'Pharm. Tunde Adeyemi',
      '+234 802 918 4410',
      'MERCHANT_OWNER',
      'Olaiya',
      '',
      now,
      now,
    ]);

    await tx.execute(insertUserSql, [
      restOwner1Id,
      'kitchen@oriolokun.ng',
      hashPassword('MerchantDemo2026!'),
      'Chef Biodun Adebisi',
      '+234 809 551 7820',
      'MERCHANT_OWNER',
      'Dada Estate',
      '',
      now,
      now,
    ]);

    await tx.execute(insertUserSql, [
      restOwner2Id,
      'orders@asawabistro.ng',
      hashPassword('MerchantDemo2026!'),
      'Kemi Afolabi',
      '+234 813 224 6109',
      'MERCHANT_OWNER',
      'Ring Road / Lameco',
      '',
      now,
      now,
    ]);

    const orgPharm1 = crypto.randomUUID();
    const orgPharm2 = crypto.randomUUID();
    const orgPharm3 = crypto.randomUUID();
    const orgRest1 = crypto.randomUUID();
    const orgRest2 = crypto.randomUUID();
    const orgLocal1 = crypto.randomUUID();

    const insertOrgSql = 'INSERT INTO organisations (id, name, slug, created_at) VALUES ($1, $2, $3, $4)';
    await tx.execute(insertOrgSql, [orgPharm1, 'Oluyole Care Apothecary Ltd', 'oluyole-care-org', now]);
    await tx.execute(insertOrgSql, [orgPharm2, 'Alafia Communal Pharmacy', 'alafia-communal-org', now]);
    await tx.execute(insertOrgSql, [orgPharm3, 'Ibukun Oluwa Pharmacy', 'ibukun-oluwa-org', now]);
    await tx.execute(insertOrgSql, [orgRest1, 'Ori-Olokun Heritage Kitchen', 'ori-olokun-org', now]);
    await tx.execute(insertOrgSql, [orgRest2, 'Asawa Contemporary Bistro', 'asawa-bistro-org', now]);
    await tx.execute(insertOrgSql, [orgLocal1, 'Odua Botanical & Home Goods', 'odua-botanical-org', now]);

    const insertMemberSql =
      'INSERT INTO organisation_memberships (id, organisation_id, user_id, role, created_at) VALUES ($1, $2, $3, $4, $5)';
    await tx.execute(insertMemberSql, [crypto.randomUUID(), orgPharm1, pharmOwner1Id, 'MERCHANT_OWNER', now]);
    await tx.execute(insertMemberSql, [crypto.randomUUID(), orgPharm2, pharmOwner2Id, 'MERCHANT_OWNER', now]);
    await tx.execute(insertMemberSql, [crypto.randomUUID(), orgRest1, restOwner1Id, 'MERCHANT_OWNER', now]);
    await tx.execute(insertMemberSql, [crypto.randomUUID(), orgRest2, restOwner2Id, 'MERCHANT_OWNER', now]);

    const bizPharm1 = crypto.randomUUID();
    const bizPharm2 = crypto.randomUUID();
    const bizPharm3 = crypto.randomUUID();
    const bizRest1 = crypto.randomUUID();
    const bizRest2 = crypto.randomUUID();
    const bizLocal1 = crypto.randomUUID();

    const insertBizSql = `
      INSERT INTO businesses (
        id, organisation_id, slug, name, type, category_label, tagline, description,
        verification_status, pcn_license_ref, superintendent_pharmacist,
        area, address, landmark, latitude, longitude, phone, email, hero_image_url,
        is_featured, is_demo, hours_verified, average_response_minutes, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8,
        $9, $10, $11,
        $12, $13, $14, $15, $16, $17, $18, $19,
        $20, TRUE, $21, $22, $23, $24
      )
    `;

    await tx.execute(insertBizSql, [
      bizPharm1,
      orgPharm1,
      'oluyole-care-pharmacy-oke-fia',
      'Oluyole Care Pharmacy',
      'PHARMACY',
      'Community Pharmacy',
      'Verified prescription guidance, everyday wellness & rapid Osogbo dispatch.',
      'Licensed community pharmacy serving Oke-Fia and Government House axis with dedicated cold-chain storage, chronic care refills, and direct pharmacist availability checks.',
      'VERIFIED',
      'PCN-OS-2024-0184',
      'Pharm. Folake Oyekanmi (FPSN)',
      'Oke-Fia',
      '28 Alekuwodo-Oke Fia Link Road, Osogbo',
      'Opposite State Secretariat Annex Gate',
      7.7758,
      4.5452,
      '+234 803 771 2045',
      'care@oluyolecare.ng',
      '/images/pharm_oluyole_store.jpg',
      false,
      true,
      9,
      now,
      now,
    ]);

    await tx.execute(insertBizSql, [
      bizPharm2,
      orgPharm2,
      'alafia-communal-pharmacy-olaiya',
      'Alafia Communal Pharmacy',
      'PHARMACY',
      'Clinical & Paediatric Pharmacy',
      'Direct dispensary ordering and pharmacist checks for paediatric & family care.',
      'Positioned at the heart of Olaiya Junction. Every order or availability check is overseen by an on-duty pharmacist before leaving the counter.',
      'VERIFIED',
      'PCN-OS-2023-0912',
      'Pharm. Tunde Adeyemi',
      'Olaiya',
      '112 Station Road, Olaiya Junction, Osogbo',
      'Beside Olaiya Flyover North Ramp',
      7.7689,
      4.5571,
      '+234 802 918 4410',
      'desk@alafiacommunal.ng',
      '/images/pharm_alafia_counter.jpg',
      false,
      true,
      14,
      now,
      now,
    ]);

    await tx.execute(insertBizSql, [
      bizPharm3,
      orgPharm3,
      'ibukun-oluwa-pharmacy-oja-oba',
      'Ibukun Oluwa Pharmacy',
      'PHARMACY',
      'Neighbourhood Dispensary',
      'Evening-hours community dispensary near Oja Oba central axis.',
      'Serving Oja Oba and Isale Osun households. Provider license documentation is currently undergoing annual Nítòsí re-verification.',
      'PENDING_REVIEW',
      'PCN-OS-2025-PENDING',
      'Pharm. Segun Babalola',
      'Oja Oba',
      '74 Catholic Mission Road, Oja Oba, Osogbo',
      'Two minutes from Ataoja Palace Square',
      7.7621,
      4.5635,
      '+234 807 402 1955',
      'hello@ibukunpharmacy.ng',
      '/images/pharm_ibukun_dispensary.jpg',
      false,
      false,
      22,
      now,
      now,
    ]);

    await tx.execute(insertBizSql, [
      bizRest1,
      orgRest1,
      'ori-olokun-heritage-kitchen-dada-estate',
      'Ori-Olokun Heritage Kitchen',
      'RESTAURANT',
      'Contemporary Yoruba Kitchen',
      'Wood-fired party Jollof, pounded yam & slow-braised goat meat.',
      'Rooted in Osun culinary tradition with disciplined kitchen hygiene, sealed heat-retaining packaging, and direct local rider handoff.',
      'VERIFIED',
      null,
      null,
      'Dada Estate',
      '19 Oba Adesoji Aderemi Way, Dada Estate, Osogbo',
      'Adjacent to Dada Estate Community Hall',
      7.7845,
      4.5712,
      '+234 809 551 7820',
      'kitchen@oriolokun.ng',
      '/images/rest_oriolokun_dining.jpg',
      false,
      true,
      12,
      now,
      now,
    ]);

    await tx.execute(insertBizSql, [
      bizRest2,
      orgRest2,
      'asawa-contemporary-bistro-lameco',
      'Asawa Contemporary Bistro',
      'RESTAURANT',
      'Grills, Bowls & Artisanal Drinks',
      'Charred suya platters, herb rice bowls & cold-pressed hibiscus zobo.',
      'An independent Osogbo dining room along Ring Road offering freshly grilled proteins, roasted plantain platters, and house-brewed botanical beverages.',
      'VERIFIED',
      null,
      null,
      'Ring Road / Lameco',
      '42 Ring Road, Lameco Roundabout, Osogbo',
      'Opposite Lameco Fuel Station Plaza',
      7.7892,
      4.5398,
      '+234 813 224 6109',
      'orders@asawabistro.ng',
      '/images/rest_asawa_grill.jpg',
      false,
      true,
      10,
      now,
      now,
    ]);

    await tx.execute(insertBizSql, [
      bizLocal1,
      orgLocal1,
      'odua-botanical-home-goods-alekuwodo',
      'Odua Botanical & Home Goods',
      'LOCAL_BUSINESS',
      'Natural Care & Household Pantry',
      'Cold-pressed shea, black soap formulations & locally sourced provisions.',
      'Independent Osogbo maker of small-batch botanical skin care, raw Osun honey, and household essentials.',
      'VERIFIED',
      null,
      null,
      'Alekuwodo',
      '8B Fagbewesa Street, Alekuwodo, Osogbo',
      'Opposite Union Bank Annex',
      7.7724,
      4.5498,
      '+234 806 882 3100',
      'studio@oduabotanical.ng',
      '/images/local_odua_botanical.jpg',
      false,
      true,
      18,
      now,
      now,
    ]);

    const insertHourSql =
      'INSERT INTO business_hours (id, business_id, day_of_week, open_time, close_time, is_closed) VALUES ($1, $2, $3, $4, $5, $6)';
    for (const bizId of [bizPharm1, bizPharm2, bizPharm3, bizRest1, bizRest2, bizLocal1]) {
      for (let day = 0; day < 7; day++) {
        const isSunday = day === 0;
        const isLocalClosed = bizId === bizLocal1 && isSunday;
        await tx.execute(insertHourSql, [
          crypto.randomUUID(),
          bizId,
          day,
          isSunday ? '12:00' : '08:00',
          isSunday ? '19:30' : '21:30',
          isLocalClosed,
        ]);
      }
    }

    const prod1 = crypto.randomUUID();
    const prod2 = crypto.randomUUID();
    const prod3 = crypto.randomUUID();
    const prod4 = crypto.randomUUID();
    const prod5 = crypto.randomUUID();
    const prod6 = crypto.randomUUID();
    const prod7 = crypto.randomUUID();
    const prod8 = crypto.randomUUID();

    const insertProductSql = `
      INSERT INTO pharmacy_products (
        id, business_id, name, brand, generic_name, description, image_url,
        strength_or_pack, category, requires_pharmacist_review, requires_prescription,
        regulatory_classification, listing_status, availability_confidence,
        indicative_price_kobo, stock_quantity, last_confirmed_at, notes, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11,
        $12, $13, $14,
        $15, $16, $17, $18, $19, $20
      )
    `;

    await tx.execute(insertProductSql, [
      prod1,
      bizPharm1,
      'Coartem 80/480mg',
      'Novartis',
      'Artemether / Lumefantrine',
      'Standard adult antimalarial combination blister course checked by dispensary staff before release.',
      '/images/prod_coartem_blister.jpg',
      '6 Tablets (Adult Course)',
      'Antimalarial Therapy',
      true,
      false,
      'REQUIRES_PHARMACIST_REVIEW',
      'ACTIVE',
      'PROVIDER_CONFIRMED',
      380000,
      18,
      now,
      'Pharmacist confirmation required before dispatch.',
      now,
      now,
    ]);

    await tx.execute(insertProductSql, [
      prod2,
      bizPharm1,
      'Emzor Paracetamol 500mg',
      'Emzor',
      'Acetaminophen',
      'Everyday household analgesic & fever relief caplets sealed in tamper-evident foil packs.',
      '/images/prod_paracetamol_pack.jpg',
      'Pack of 24 Caplets',
      'Pain & Fever Relief',
      false,
      false,
      'ELIGIBLE_ORDINARY',
      'ACTIVE',
      'PROVIDER_CONFIRMED',
      95000,
      45,
      now,
      'Eligible OTC item stocked at Oke-Fia counter.',
      now,
      now,
    ]);

    await tx.execute(insertProductSql, [
      prod3,
      bizPharm1,
      'Lantus SoloStar Insulin Pen',
      'Sanofi',
      'Insulin Glargine 100 IU/mL',
      'Cold-chain prefilled insulin pen stored between 2°C and 8°C. Valid prescription required.',
      '/images/prod_insulin_pen.jpg',
      '3mL Prefilled Pen (Cold Chain)',
      'Diabetes & Endocrine Care',
      true,
      true,
      'REQUIRES_PRESCRIPTION',
      'ACTIVE',
      'AWAITING_CONFIRMATION',
      1850000,
      6,
      null,
      'Cold-chain stock check & prescription validation required.',
      now,
      now,
    ]);

    await tx.execute(insertProductSql, [
      prod8,
      bizPharm1,
      'Tramadol 50mg Capsules',
      'Restricted Schedule',
      'Tramadol Hydrochloride',
      'Controlled opioid analgesic — strictly excluded from online commerce under Nigerian regulations.',
      '/images/prod_tramadol_restricted.jpg',
      'Blister of 10 Capsules',
      'Controlled Substances',
      true,
      true,
      'PROHIBITED_CONTROLLED',
      'PAUSED',
      'UNAVAILABLE',
      null,
      0,
      now,
      'Controlled drug: cannot be purchased or delivered online.',
      now,
      now,
    ]);

    await tx.execute(insertProductSql, [
      prod4,
      bizPharm2,
      'Augmentin 625mg',
      'GSK',
      'Amoxicillin / Clavulanic Acid',
      'Prescription antibiotic tablets. Must present a verifiable clinician prescription reference at checkout.',
      '/images/prod_augmentin_pack.jpg',
      '14 Film-Coated Tablets',
      'Antibacterial Therapy',
      true,
      true,
      'REQUIRES_PRESCRIPTION',
      'ACTIVE',
      'PROVIDER_CONFIRMED',
      1120000,
      12,
      now,
      'Requires valid clinical prescription verification prior to dispensing.',
      now,
      now,
    ]);

    await tx.execute(insertProductSql, [
      prod5,
      bizPharm2,
      'ORS + Zinc Paediatric Kit',
      'Emzor',
      'Oral Rehydration Salts & Zinc 20mg',
      'Co-packaged rehydration sachets and dispersible zinc tablets for family hydration care.',
      '/images/prod_ors_zinc.jpg',
      '5 Sachets + 10 Tablets',
      'Paediatric Care',
      false,
      false,
      'ELIGIBLE_ORDINARY',
      'ACTIVE',
      'PROVIDER_CONFIRMED',
      160000,
      30,
      now,
      'Readily available at Olaiya dispensing window.',
      now,
      now,
    ]);

    await tx.execute(insertProductSql, [
      prod6,
      bizPharm2,
      'Ventolin Evohaler 100mcg',
      'GSK',
      'Salbutamol Sulfate Inhaler',
      'Metered-dose bronchodilator inhaler for clinician-managed respiratory care.',
      '/images/prod_ventolin_inhaler.jpg',
      '200 Metered Doses',
      'Respiratory Care',
      true,
      true,
      'REQUIRES_PRESCRIPTION',
      'ACTIVE',
      'UNAVAILABLE',
      680000,
      0,
      now,
      'Currently out of stock at Olaiya branch; submit an enquiry for restock ETA.',
      now,
      now,
    ]);

    await tx.execute(insertProductSql, [
      prod7,
      bizPharm3,
      'Vitamin C + Zinc Effervescent',
      'Vitabiotics',
      'Ascorbic Acid 1000mg / Zinc',
      'Daily wellness effervescent tablets awaiting Nítòsí administrative product review.',
      '/images/prod_vitaminc_effervescent.jpg',
      'Tube of 20 Tablets',
      'Daily Wellness',
      false,
      false,
      'NOT_APPROVED',
      'PENDING_ADMIN_APPROVAL',
      'UNVERIFIED',
      280000,
      20,
      null,
      'Awaiting Nítòsí product approval & pharmacy verification.',
      now,
      now,
    ]);

    const enq1 = crypto.randomUUID();
    await tx.execute(
      `INSERT INTO availability_enquiries (
        id, reference_code, customer_id, business_id, pharmacy_product_id,
        requested_query, quantity_requested, customer_note, fulfilment_preference,
        status, expires_at, responded_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        enq1,
        'ENQ-OSG-1042',
        customerId,
        bizPharm1,
        prod3,
        'Lantus SoloStar Insulin Pen (100 IU/mL)',
        1,
        'Checking cold-chain availability before coming from Oke-Fia.',
        'COLLECTION',
        'PENDING',
        inTwoHours,
        null,
        now,
        now,
      ],
    );

    const menu1 = crypto.randomUUID();
    const menu2 = crypto.randomUUID();
    const menu3 = crypto.randomUUID();
    const menu4 = crypto.randomUUID();
    const menu5 = crypto.randomUUID();
    const menu6 = crypto.randomUUID();

    const insertMenuSql = `
      INSERT INTO menu_items (
        id, business_id, menu_category, name, description, price_kobo, prep_time_minutes,
        is_available, dietary_note, image_url, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8, $9, $10, $11)
    `;

    await tx.execute(insertMenuSql, [
      menu1,
      bizRest1,
      'Signature Mains',
      'Smoky Firewood Jollof & Peppered Goat',
      'Long-grain party Jollof cooked over seasoned wood, served with slow-braised goat meat and sweet plantain.',
      650000,
      25,
      'Contains spicy ata rodo glaze',
      '/images/menu_jollof_goat.jpg',
      now,
      now,
    ]);

    await tx.execute(insertMenuSql, [
      menu2,
      bizRest1,
      'Heritage Swallow',
      'Iyan (Pounded Yam) & Egusi Ijebu',
      'Hand-pounded yam paired with slow-simmered melon seed soup, assorted beef, and fresh ugu greens.',
      580000,
      30,
      'Traditional family portion',
      '/images/menu_iyan_egusi.jpg',
      now,
      now,
    ]);

    await tx.execute(insertMenuSql, [
      menu3,
      bizRest1,
      'Sides & Drinks',
      'Chilled Spiced Zobo Carafe (500ml)',
      'House-steeped hibiscus petals with fresh ginger, cloves, and pineapple peel.',
      140000,
      5,
      'Naturally sweetened',
      '/images/menu_zobo_drink.jpg',
      now,
      now,
    ]);

    await tx.execute(insertMenuSql, [
      menu4,
      bizRest2,
      'Open Flame Grills',
      'Lameco Charred Beef Suya Platter',
      '250g tender sirloin dusted in toasted yaji peanut spice, red onions, charred tomatoes, and warm masa.',
      520000,
      20,
      'Contains groundnuts',
      '/images/menu_suya_platter.jpg',
      now,
      now,
    ]);

    await tx.execute(insertMenuSql, [
      menu5,
      bizRest2,
      'Grain Bowls',
      'Ofada Herb Rice & Ayamase Sauce',
      'Unpolished local Ofada rice with smoky green pepper designer stew, boiled egg, and crispy dodo.',
      610000,
      22,
      'Gluten-free',
      '/images/menu_ofada_rice.jpg',
      now,
      now,
    ]);

    await tx.execute(insertMenuSql, [
      menu6,
      bizRest2,
      'Beverages',
      'Fresh Tigernut & Date Milk (400ml)',
      'Cold-pressed kunu aya blended with whole dates and a hint of nutmeg.',
      180000,
      5,
      'Dairy-free',
      '/images/menu_tigernut_drink.jpg',
      now,
      now,
    ]);

    const ord1 = crypto.randomUUID();
    await tx.execute(
      `INSERT INTO orders (
        id, order_number, order_category, customer_id, business_id, fulfilment_method,
        delivery_area, delivery_address, delivery_instructions,
        requires_pharmacist_confirmation, requires_prescription_validation,
        subtotal_kobo, delivery_fee_kobo, service_fee_kobo, total_kobo,
        status, payment_status, payment_provider, payment_reference, is_demo,
        created_at, updated_at
      ) VALUES ($1, $2, 'RESTAURANT', $3, $4, $5, $6, $7, $8, FALSE, FALSE, $9, $10, $11, $12, $13, $14, $15, $16, TRUE, $17, $18)`,
      [
        ord1,
        'ORD-OSG-2081',
        customerId,
        bizRest1,
        'DELIVERY',
        'Oke-Fia',
        'Plot 14, Gbongan Road, near Oke-Fia Roundabout, Osogbo',
        'Call at the cream gate upon arrival',
        790000,
        70000,
        19750,
        879750,
        'PREPARING',
        'PAID',
        'FLUTTERWAVE',
        'FLW-NIT-2081-DEMO',
        now,
        now,
      ],
    );

    await tx.execute(
      'INSERT INTO order_items (id, order_id, menu_item_id, pharmacy_product_id, item_name, unit_price_kobo, quantity, line_total_kobo) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7)',
      [crypto.randomUUID(), ord1, menu1, 'Smoky Firewood Jollof & Peppered Goat', 650000, 1, 650000],
    );
    await tx.execute(
      'INSERT INTO order_items (id, order_id, menu_item_id, pharmacy_product_id, item_name, unit_price_kobo, quantity, line_total_kobo) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7)',
      [crypto.randomUUID(), ord1, menu3, 'Chilled Spiced Zobo Carafe (500ml)', 140000, 1, 140000],
    );

    await tx.execute(
      'INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [crypto.randomUUID(), ord1, 'PENDING', 'Order placed and awaiting verified payment', 'Adesewa Ogunleye', now],
    );
    await tx.execute(
      'INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [crypto.randomUUID(), ord1, 'ACCEPTED', 'Payment verified via Flutterwave webhook; kitchen accepted', 'Chef Biodun Adebisi', now],
    );
    await tx.execute(
      'INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [crypto.randomUUID(), ord1, 'PREPARING', 'Kitchen is preparing your firewood Jollof', 'Chef Biodun Adebisi', now],
    );

    await tx.execute(
      `INSERT INTO payments (id, order_id, provider, reference, amount_kobo, currency, status, gateway_transaction_id, created_at, updated_at)
       VALUES ($1, $2, 'FLUTTERWAVE', 'FLW-NIT-2081-DEMO', 879750, 'NGN', 'PAID', '99182746', $3, $4)`,
      [crypto.randomUUID(), ord1, now, now],
    );

    await tx.execute(
      `INSERT INTO delivery_requests (id, order_id, partner_id, status, estimated_minutes, is_approaching_destination, created_at, updated_at)
       VALUES ($1, $2, $3, 'ASSIGNED', 28, FALSE, $4, $5)`,
      [crypto.randomUUID(), ord1, partner1Id, now, now],
    );

    const ordPharm = crypto.randomUUID();
    await tx.execute(
      `INSERT INTO orders (
        id, order_number, order_category, customer_id, business_id, fulfilment_method,
        delivery_area, delivery_address, delivery_instructions,
        requires_pharmacist_confirmation, requires_prescription_validation,
        subtotal_kobo, delivery_fee_kobo, service_fee_kobo, total_kobo,
        status, payment_status, payment_provider, payment_reference, is_demo,
        created_at, updated_at
      ) VALUES ($1, $2, 'PHARMACY', $3, $4, $5, $6, $7, $8, FALSE, FALSE, $9, $10, $11, $12, $13, $14, $15, $16, TRUE, $17, $18)`,
      [
        ordPharm,
        'ORD-OSG-3014',
        customerId,
        bizPharm1,
        'DELIVERY',
        'Oke-Fia',
        'Plot 14, Gbongan Road, near Oke-Fia Roundabout, Osogbo',
        'Hand directly to Adesewa at reception',
        190000,
        70000,
        4750,
        264750,
        'OUT_FOR_DELIVERY',
        'PAID',
        'PAYSTACK',
        'PSK-NIT-3014-DEMO',
        now,
        now,
      ],
    );

    await tx.execute(
      'INSERT INTO order_items (id, order_id, menu_item_id, pharmacy_product_id, item_name, unit_price_kobo, quantity, line_total_kobo) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7)',
      [crypto.randomUUID(), ordPharm, prod2, 'Emzor Paracetamol 500mg (Pack of 24 Caplets)', 95000, 2, 190000],
    );

    await tx.execute(
      'INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [crypto.randomUUID(), ordPharm, 'PENDING', 'Pharmacy order submitted', 'Adesewa Ogunleye', now],
    );
    await tx.execute(
      'INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [crypto.randomUUID(), ordPharm, 'ACCEPTED', 'Dispensary team verified eligibility & accepted order', 'Pharm. Folake Oyekanmi', now],
    );
    await tx.execute(
      'INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [crypto.randomUUID(), ordPharm, 'PREPARING', 'Sealed in tamper-evident Nítòsí pharmacy bag', 'Pharm. Folake Oyekanmi', now],
    );
    await tx.execute(
      'INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [crypto.randomUUID(), ordPharm, 'READY_FOR_DISPATCH', 'Ready for Osun Swift Dispatch rider handoff', 'Pharm. Folake Oyekanmi', now],
    );
    await tx.execute(
      'INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [crypto.randomUUID(), ordPharm, 'OUT_FOR_DELIVERY', 'Rider collected parcel and is approaching Oke-Fia Roundabout', 'Osun Swift Dispatch', now],
    );

    await tx.execute(
      `INSERT INTO payments (id, order_id, provider, reference, amount_kobo, currency, status, gateway_transaction_id, created_at, updated_at)
       VALUES ($1, $2, 'PAYSTACK', 'PSK-NIT-3014-DEMO', 264750, 'NGN', 'PAID', 'PSK-910283', $3, $4)`,
      [crypto.randomUUID(), ordPharm, now, now],
    );

    await tx.execute(
      `INSERT INTO delivery_requests (id, order_id, partner_id, status, estimated_minutes, is_approaching_destination, created_at, updated_at)
       VALUES ($1, $2, $3, 'IN_TRANSIT', 4, TRUE, $4, $5)`,
      [crypto.randomUUID(), ordPharm, partner1Id, now, now],
    );

    await tx.execute(
      'INSERT INTO notifications (id, user_id, title, message, category, is_read, created_at) VALUES ($1, $2, $3, $4, $5, FALSE, $6)',
      [
        crypto.randomUUID(),
        pharmOwner1Id,
        'New availability enquiry ENQ-OSG-1042',
        'Customer requested Lantus SoloStar Insulin Pen (100 IU/mL) for collection.',
        'ENQUIRY',
        now,
      ],
    );
  });

  await seedDemoRiders(db);
}

async function ensureUpgradeDemoRecords(db: DbExecutor): Promise<void> {
  const now = new Date().toISOString();
  const oluyole = await db.queryOne<{ id: string }>(
    "SELECT id FROM businesses WHERE slug = 'oluyole-care-pharmacy-oke-fia' LIMIT 1",
  );
  if (!oluyole) return;

  const hasTramadol = await db.queryOne<{ id: string }>(
    "SELECT id FROM pharmacy_products WHERE business_id = $1 AND name LIKE 'Tramadol%' LIMIT 1",
    [oluyole.id],
  );

  if (!hasTramadol) {
    await db.execute(
      `INSERT INTO pharmacy_products (
        id, business_id, name, brand, generic_name, description, image_url,
        strength_or_pack, category, requires_pharmacist_review, requires_prescription,
        regulatory_classification, listing_status, availability_confidence,
        indicative_price_kobo, stock_quantity, last_confirmed_at, notes, created_at, updated_at
      ) VALUES (
        $1, $2, 'Tramadol 50mg Capsules', 'Restricted Schedule', 'Tramadol Hydrochloride',
        'Controlled opioid analgesic — strictly excluded from online commerce under Nigerian regulations.',
        '/images/prod_tramadol_restricted.jpg',
        'Blister of 10 Capsules', 'Controlled Substances', TRUE, TRUE,
        'PROHIBITED_CONTROLLED', 'PAUSED', 'UNAVAILABLE', NULL, 0, $3,
        'Controlled drug: cannot be purchased or delivered online.', $4, $5
      )`,
      [crypto.randomUUID(), oluyole.id, now, now, now],
    );
  }
  await seedDemoRiders(db);
}

// Valid 1x1 Terracotta-tinted PNG for demo motorcycle ownership verification review
const VALID_SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export async function seedDemoRiders(db: DbExecutor): Promise<void> {
  if (!isDemoDataEnabled()) {
    return;
  }
  const countRow = await db.queryOne<{ c: number | string }>(
    'SELECT COUNT(*)::int AS c FROM rider_profiles WHERE is_demo = TRUE',
  );
  if (Number(countRow?.c ?? 0) > 0) {
    return;
  }

  const now = new Date().toISOString();
  const idleSince = new Date(Date.now() - 18 * 60 * 1000).toISOString();
  const riderPasswordHash = hashPassword('NitosiRider2026!');

  const demoRiders = [
    {
      userId: crypto.randomUUID(),
      riderId: crypto.randomUUID(),
      email: 'rider.tunde@nitosi.ng',
      fullName: 'Tunde Adeyemi',
      phone: '+234 803 811 2401',
      area: 'Oke-Fia',
      address: '12 Gbongan Road, Oke-Fia, Osogbo',
      plate: 'OSG-214-QA',
      model: 'Bajaj Boxer BM150',
      emergencyName: 'Kemi Adeyemi',
      emergencyPhone: '+234 805 110 9921',
      verificationStatus: 'APPROVED',
      availabilityStatus: 'ONLINE',
      operationalState: 'ONLINE_AVAILABLE',
      lat: 7.7755,
      lng: 4.5502,
      completed: 14,
      declined: 1,
    },
    {
      userId: crypto.randomUUID(),
      riderId: crypto.randomUUID(),
      email: 'rider.sadiq@nitosi.ng',
      fullName: 'Sadiq Ibrahim',
      phone: '+234 806 392 4418',
      area: 'Olaiya',
      address: '7 Alekuwodo Junction, near Olaiya, Osogbo',
      plate: 'OSG-408-QB',
      model: 'TVS HLX 125',
      emergencyName: 'Musa Ibrahim',
      emergencyPhone: '+234 802 449 7831',
      verificationStatus: 'APPROVED',
      availabilityStatus: 'ONLINE',
      operationalState: 'ONLINE_AVAILABLE',
      lat: 7.7688,
      lng: 4.554,
      completed: 9,
      declined: 0,
    },
    {
      userId: crypto.randomUUID(),
      riderId: crypto.randomUUID(),
      email: 'rider.kunle@nitosi.ng',
      fullName: 'Kunle Balogun',
      phone: '+234 807 904 1152',
      area: 'Ring Road / Lameco',
      address: 'Plot 3, Lameco Roundabout, Osogbo',
      plate: 'OSG-771-KA',
      model: 'Haojue Lucky 125',
      emergencyName: 'Bisi Balogun',
      emergencyPhone: '+234 809 301 5510',
      verificationStatus: 'APPROVED',
      availabilityStatus: 'ONLINE',
      operationalState: 'ONLINE_AVAILABLE',
      lat: 7.7832,
      lng: 4.539,
      completed: 22,
      declined: 2,
    },
    {
      userId: crypto.randomUUID(),
      riderId: crypto.randomUUID(),
      email: 'rider.damilola@nitosi.ng',
      fullName: 'Damilola Ojo',
      phone: '+234 813 628 7704',
      area: 'Alekuwodo',
      address: '19 Sabo Road, Alekuwodo, Osogbo',
      plate: 'OSG-902-LA',
      model: 'Bajaj Boxer BM150',
      emergencyName: 'Sola Ojo',
      emergencyPhone: '+234 803 771 2908',
      verificationStatus: 'PENDING_REVIEW',
      availabilityStatus: 'OFFLINE',
      operationalState: 'OFFLINE',
      lat: 7.7798,
      lng: 4.5442,
      completed: 0,
      declined: 0,
    },
  ] as const;

  const pngBuf = Buffer.from(VALID_SAMPLE_PNG_BASE64, 'base64');

  for (const r of demoRiders) {
    await db.execute(
      `INSERT INTO users (id, email, password_hash, full_name, phone, role, default_area, saved_address, is_demo, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'RIDER', $6, $7, TRUE, $8, $8)
       ON CONFLICT (id) DO NOTHING`,
      [r.userId, r.email, riderPasswordHash, r.fullName, r.phone, r.area, r.address, now],
    );

    await db.execute(
      `INSERT INTO rider_profiles (
         id, user_id, full_name, phone, residential_address, operating_area, vehicle_type,
         plate_number, vehicle_model, emergency_contact_name, emergency_contact_phone,
         verification_status, availability_status, operational_state, location_permission_granted,
         approved_at, last_active_at, idle_since_at, completed_deliveries_count, declined_offers_count,
         is_demo, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'MOTORCYCLE', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, TRUE, $20, $20)`,
      [
        r.riderId,
        r.userId,
        r.fullName,
        r.phone,
        r.address,
        r.area,
        r.plate,
        r.model,
        r.emergencyName,
        r.emergencyPhone,
        r.verificationStatus,
        r.availabilityStatus,
        r.operationalState,
        r.verificationStatus === 'APPROVED',
        r.verificationStatus === 'APPROVED' ? now : null,
        r.availabilityStatus === 'ONLINE' ? now : null,
        r.availabilityStatus === 'ONLINE' ? idleSince : null,
        r.completed,
        r.declined,
        now,
      ],
    );

    const docId = crypto.randomUUID();
    const storagePath = `private/riders/${r.riderId}/demo-motorcycle.png`;
    await db.execute(
      `INSERT INTO rider_verification_documents (
         id, rider_id, document_type, original_filename, mime_type, size_bytes, storage_path,
         verification_status, reviewed_at, created_at
       ) VALUES ($1, $2, 'MOTORCYCLE_OWNERSHIP', $3, 'image/png', $4, $5, $6, $7, $8)`,
      [
        docId,
        r.riderId,
        `${r.plate.toLowerCase()}-motorcycle.png`,
        pngBuf.length,
        storagePath,
        r.verificationStatus,
        r.verificationStatus === 'APPROVED' ? now : null,
        now,
      ],
    );

    await db.execute(
      `INSERT INTO rider_verification_photo_blobs (storage_path, mime_type, size_bytes, data, created_at)
       VALUES ($1, 'image/png', $2, $3, $4)`,
      [storagePath, pngBuf.length, pngBuf, now],
    );

    if (r.availabilityStatus === 'ONLINE') {
      await db.execute(
        `INSERT INTO rider_latest_location (
           rider_id, latitude, longitude, accuracy_meters, heading_degrees, speed_mps, recorded_at, received_at
         ) VALUES ($1, $2, $3, 12, 45, 4.2, $4, $4)`,
        [r.riderId, r.lat, r.lng, now],
      );
    }
  }
}
