// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Demo data: 3 stores, staff for each role, 40 products, stock, customers.
 * Run: npm run db:seed   (safe to re-run; it upserts)
 */
import { PrismaClient, Role } from '@prisma/client';
import * as bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

const STORES = [
  { code: 'PP01', name: 'Phnom Penh - Central', address: 'Street 51, Daun Penh, Phnom Penh', phone: '023 000 001', taxRate: 0.1, khrRate: 4100 },
  { code: 'PP02', name: 'Phnom Penh - Toul Kork', address: 'Street 315, Toul Kork, Phnom Penh', phone: '023 000 002', taxRate: 0.1, khrRate: 4100 },
  { code: 'SR01', name: 'Siem Reap - Old Market', address: 'Pub Street, Siem Reap', phone: '063 000 001', taxRate: 0.1, khrRate: 4100 },
];

const CATALOGUE: Record<string, [string, string, number, number, boolean?][]> = {
  // [name, unit, cost, price, taxable]
  Beverages: [
    ['Mineral Water 500ml', 'btl', 0.15, 0.35], ['Coca-Cola 330ml', 'can', 0.35, 0.65], ['Iced Coffee', 'cup', 0.6, 1.5],
    ['Green Tea 500ml', 'btl', 0.4, 0.8], ['Orange Juice 1L', 'btl', 1.2, 2.2], ['Energy Drink 250ml', 'can', 0.45, 0.9],
    ['Beer 330ml', 'can', 0.55, 1.0], ['Soy Milk 250ml', 'box', 0.3, 0.6],
  ],
  Snacks: [
    ['Potato Chips 70g', 'pack', 0.6, 1.1], ['Chocolate Bar', 'pcs', 0.5, 1.0], ['Instant Noodles', 'pack', 0.25, 0.5],
    ['Biscuits 200g', 'pack', 0.7, 1.3], ['Peanuts 150g', 'pack', 0.6, 1.2], ['Dried Mango 100g', 'pack', 1.1, 2.0],
  ],
  'Fresh Food': [
    ['Bananas', 'kg', 0.6, 1.2, false], ['Apples', 'kg', 1.8, 3.2, false], ['Jasmine Rice 5kg', 'bag', 4.5, 6.5, false],
    ['Eggs (10)', 'tray', 1.0, 1.6, false], ['Chicken Breast', 'kg', 3.0, 4.8, false], ['Bread Loaf', 'pcs', 0.9, 1.5, false],
  ],
  Household: [
    ['Laundry Detergent 1kg', 'pack', 2.0, 3.5], ['Dish Soap 500ml', 'btl', 0.8, 1.5], ['Toilet Paper (10)', 'pack', 2.5, 4.0],
    ['Trash Bags (30)', 'pack', 0.9, 1.8], ['Light Bulb LED 9W', 'pcs', 1.2, 2.5], ['Batteries AA (4)', 'pack', 1.0, 2.2],
  ],
  'Personal Care': [
    ['Shampoo 400ml', 'btl', 2.2, 3.9], ['Toothpaste 150g', 'pcs', 0.9, 1.7], ['Soap Bar', 'pcs', 0.35, 0.8],
    ['Hand Sanitizer 250ml', 'btl', 1.0, 2.0], ['Sunscreen SPF50', 'btl', 4.0, 7.5], ['Deodorant', 'pcs', 1.8, 3.2],
  ],
};

async function main() {
  const password = await bcrypt.hash('Password@123', 10);

  const stores = [];
  for (const s of STORES) {
    stores.push(await prisma.store.upsert({ where: { code: s.code }, update: s, create: s }));
  }
  // Prices are set per store group. Siem Reap is a tourist area: its group sells slightly higher.
  const tourist = await prisma.storeGroup.upsert({ where: { name: 'Tourist area' }, update: {}, create: { code: 'TOUR', name: 'Tourist area', note: 'Siem Reap: prices about 10% higher' } });
  const city = await prisma.storeGroup.upsert({ where: { name: 'City stores' }, update: {}, create: { code: 'CITY', name: 'City stores', note: 'Phnom Penh: normal prices' } });
  // Each store group sells at its own price group; BROWN APP prices every BROWN App order (made by the migration)
  const touristPg = await prisma.priceGroup.upsert({ where: { code: 'TOUR' }, update: {}, create: { code: 'TOUR', name: 'Tourist area' } });
  const cityPg = await prisma.priceGroup.upsert({ where: { code: 'CITY' }, update: {}, create: { code: 'CITY', name: 'City stores' } });
  await prisma.storeGroup.update({ where: { id: tourist.id }, data: { priceGroupId: touristPg.id } });
  await prisma.storeGroup.update({ where: { id: city.id }, data: { priceGroupId: cityPg.id } });
  if (!(await prisma.priceGroup.count({ where: { kind: 'APP' } }))) await prisma.priceGroup.create({ data: { code: 'APP', name: 'BROWN APP', kind: 'APP', note: 'Every BROWN App order, in every store' } });
  // Delivery partners: their orders are entered at the POS, at the partner's prices (here: about 20% more in the city)
  const partners: { id: string; code: string }[] = [];
  for (const [i, [code, name]] of [['GRAB', 'Grab'], ['FOODPANDA', 'foodpanda'], ['NHAM24', 'Nham24']].entries()) {
    partners.push(await prisma.deliveryPartner.upsert({ where: { code }, update: {}, create: { code, name, sortOrder: i } }));
  }
  // every group works with every partner (untick a partner on a group on the Store groups page)
  await prisma.storeGroupPartner.createMany({ data: [tourist, city].flatMap((g) => partners.map((p) => ({ groupId: g.id, partnerId: p.id }))), skipDuplicates: true });
  for (const st of stores) {
    const groupId = st.code === 'SR01' ? tourist.id : city.id;
    if (!st.groupId) await prisma.store.update({ where: { id: st.id }, data: { groupId } });
  }

  const user = (email: string, fullName: string, role: Role, storeIds: string[]) =>
    prisma.user.upsert({
      where: { email },
      update: {},
      create: { email, fullName, role, passwordHash: password, stores: { create: storeIds.map((storeId) => ({ storeId })) } },
    });

  await user('admin@pos.local', 'Super Admin', Role.SUPER_ADMIN, []);
  await user('manager.pp@pos.local', 'Sokha Chan (PP Manager)', Role.STORE_MANAGER, [stores[0].id, stores[1].id]);
  await user('manager.sr@pos.local', 'Dara Lim (SR Manager)', Role.STORE_MANAGER, [stores[2].id]);
  await user('cashier1@pos.local', 'Srey Mom (Cashier PP01)', Role.CASHIER, [stores[0].id]);
  await user('cashier2@pos.local', 'Visal Kim (Cashier PP02)', Role.CASHIER, [stores[1].id]);
  await user('cashier3@pos.local', 'Bopha Sok (Cashier SR01)', Role.CASHIER, [stores[2].id]);
  // Manager approval PINs (typed on a cashier's POS for big discounts, refunds and voids)
  for (const [email, pin] of [['manager.pp@pos.local', '2580'], ['manager.sr@pos.local', '1397'], ['admin@pos.local', '9024']]) {
    await prisma.user.update({ where: { email }, data: { approvalPinHash: await bcrypt.hash(pin, 10) } });
  }

  let n = 0;
  for (const [categoryName, items] of Object.entries(CATALOGUE)) {
    const category =
      (await prisma.category.findFirst({ where: { name: categoryName, parentId: null } })) ??
      (await prisma.category.create({ data: { name: categoryName } }));
    for (const [name, unit, cost, price, taxable = true] of items) {
      n++;
      const sku = `SKU-${String(n).padStart(4, '0')}`;
      const product = await prisma.product.upsert({
        where: { sku },
        update: {},
        create: {
          sku, name, unit, taxable,
          barcode: `885000${String(n).padStart(6, '0')}`,
          costPrice: cost, sellPrice: price, categoryId: category.id,
        },
      });
      const touristPrice = Math.round(price * 1.1 * 100) / 100;
      await prisma.groupPrice.upsert({ where: { priceGroupId_productId: { priceGroupId: touristPg.id, productId: product.id } }, update: {}, create: { priceGroupId: touristPg.id, productId: product.id, price: touristPrice } });
      for (const partner of partners.slice(0, 2)) {
        const partnerPrice = Math.round(price * 1.2 * 20) / 20; // to 5 cents
        await prisma.partnerPrice.upsert({ where: { partnerId_groupId_productId: { partnerId: partner.id, groupId: city.id, productId: product.id } }, update: {}, create: { partnerId: partner.id, groupId: city.id, productId: product.id, price: partnerPrice } });
      }
      for (const [i, store] of stores.entries()) {
        const quantity = 20 + ((n * 7 + i * 13) % 80);
        const existing = await prisma.inventory.findUnique({ where: { storeId_productId: { storeId: store.id, productId: product.id } } });
        if (existing) continue;
        await prisma.inventory.create({
          data: {
            // the price comes from the store's group (database trigger)
            storeId: store.id, productId: product.id, quantity, reorderLevel: 15,
          },
        });
        await prisma.stockMovement.create({
          data: { storeId: store.id, productId: product.id, type: 'PURCHASE', quantity, balanceAfter: quantity, note: 'Opening stock' },
        });
      }
    }
  }

  const customers = [
    ['M0000001', 'Chea Sokunthea', '012345678'], ['M0000002', 'Ly Vannak', '017222333'],
    ['M0000003', 'Heng Malis', '098765432'], ['M0000004', 'Tep Rithy', '010111222'],
  ];
  for (const [code, name, phone] of customers) {
    await prisma.customer.upsert({ where: { code }, update: {}, create: { code, name, phone, points: 500 } });
  }

  // Suppliers
  const suppliers = [
    { code: 'SUP-BEV', name: 'Mekong Beverages Co.', contactName: 'Mr. Sopheak', phone: '012 111 222', email: 'orders@mekongbev.example', paymentTermsDays: 30 },
    { code: 'SUP-FMCG', name: 'Angkor Distribution', contactName: 'Ms. Lina', phone: '015 333 444', paymentTermsDays: 15 },
    { code: 'SUP-FRESH', name: 'Kandal Fresh Farm', phone: '017 555 666', paymentTermsDays: 0 },
  ];
  for (const sup of suppliers) await prisma.supplier.upsert({ where: { code: sup.code }, update: {}, create: sup });

  // Promotions (demo)
  if (!(await prisma.promotion.count())) {
    const bev = await prisma.category.findFirst({ where: { name: 'Beverages' } });
    const noodles = await prisma.product.findFirst({ where: { name: 'Instant Noodles' } });
    await prisma.promotion.createMany({
      data: [
        { name: 'Drinks 10% off', type: 'PERCENT_OFF', value: 10, categoryIds: bev ? [bev.id] : [], description: 'All beverages' },
        { name: 'Noodles buy 2 get 1', type: 'BUY_X_GET_Y', buyQty: 2, getQty: 1, productIds: noodles ? [noodles.id] : [] },
        { name: 'Happy hour 20% (17:00-19:00)', type: 'PERCENT_OFF', value: 20, allProducts: true, startMinute: 17 * 60, endMinute: 19 * 60, isActive: false },
      ],
    });
  }

  // KHQR demo account on the first store (replace with your real Bakong account)
  await prisma.store.update({ where: { code: 'PP01' }, data: { khqrAccountId: 'demo_shop@aclb', khqrMerchantName: 'POS DEMO SHOP', khqrCity: 'Phnom Penh' } });

  // Wallet cards (demo): 10 unused cards + one active card with $20 for the first customer (PIN 1234)
  if (!(await prisma.walletCard.count())) {
    const luhn = (body: string) => {
      let sum = 0;
      for (let i = 0; i < body.length; i++) {
        let d = Number(body[body.length - 1 - i]);
        if (i % 2 === 0) {
          d *= 2;
          if (d > 9) d -= 9;
        }
        sum += d;
      }
      return String((10 - (sum % 10)) % 10);
    };
    const cards = Array.from({ length: 11 }, (_, i) => {
      const body = `889900000000${String(i + 1).padStart(3, '0')}`;
      return { cardNumber: body + luhn(body), serialNumber: `DEMO${String(i + 1).padStart(2, '0')}-SERIAL` };
    });
    await prisma.walletCard.createMany({ data: cards });
    const member = await prisma.customer.findUnique({ where: { code: 'M0000001' } });
    const first = await prisma.walletCard.update({
      where: { cardNumber: cards[0].cardNumber },
      data: { status: 'ACTIVE', customerId: member?.id, balance: 20, activatedAt: new Date(), pinHash: await bcrypt.hash('1234', 10) },
    });
    await prisma.walletTransaction.create({ data: { cardId: first.id, type: 'TOPUP', amount: 20, balanceAfter: 20, method: 'CASH', note: 'Demo top-up' } });
    console.log(`Wallet demo card: ${cards[0].cardNumber} (PIN 1234, $20). Unused: ${cards[1].cardNumber} with serial ${cards[1].serialNumber}, ...`);
  }

  // Coupons and gift vouchers (demo)
  if (!(await prisma.couponCampaign.count())) {
    const welcome = await prisma.couponCampaign.create({
      data: { name: 'Welcome 10%', type: 'PERCENT', value: 10, minSpend: 5, maxDiscount: 3, perCustomerLimit: 1, membersOnly: true },
    });
    await prisma.couponCode.create({ data: { campaignId: welcome.id, code: 'WELCOME10', maxUses: null } });
    const lucky = await prisma.couponCampaign.create({ data: { name: 'Lucky $1 off', type: 'AMOUNT', value: 1, minSpend: 3 } });
    await prisma.couponCode.createMany({ data: ['LUCKY-AAAA1111', 'LUCKY-BBBB2222', 'LUCKY-CCCC3333'].map((code) => ({ campaignId: lucky.id, code, maxUses: 1 })) });

    const gift = await prisma.voucherBatch.create({ data: { name: '$10 gift voucher', value: 10, count: 3, sold: true } });
    await prisma.voucher.createMany({ data: ['GVDEMO10A', 'GVDEMO10B', 'GVDEMO10C'].map((code) => ({ batchId: gift.id, code, value: 10, balance: 10, status: 'INACTIVE' })) });
    const free = await prisma.voucherBatch.create({ data: { name: '$2 thank-you voucher', value: 2, count: 2, sold: false } });
    await prisma.voucher.createMany({ data: ['GVFREE2A', 'GVFREE2B'].map((code) => ({ batchId: free.id, code, value: 2, balance: 2, status: 'ACTIVE' })) });
    console.log('Coupons: WELCOME10 (members, 10%, min $5), LUCKY-AAAA1111 ($1 off). Vouchers: GVDEMO10A (sell first), GVFREE2A (free $2).');
  }

  // Café (demo): drinks with options, bakery items; PP01 runs in café mode (queue numbers + barista screen)
  if (!(await prisma.modifierGroup.count())) {
    const group = (name: string, minSelect: number, maxSelect: number, sortOrder: number, options: [string, number, boolean?][], type: 'SIZE' | 'MODIFIER' | 'ADDON') =>
      prisma.modifierGroup.create({
        data: { name, type, minSelect, maxSelect, sortOrder, options: { create: options.map(([n, priceDelta, isDefault], i) => ({ name: n, priceDelta, isDefault: !!isDefault, sortOrder: i })) } },
      });
    const size = await group('Size', 1, 1, 1, [['Small', 0], ['Medium', 0.5, true], ['Large', 1]], 'SIZE');
    const sugar = await group('Sugar', 1, 1, 2, [['0%', 0], ['25%', 0], ['50%', 0], ['75%', 0], ['100%', 0, true]], 'MODIFIER');
    const ice = await group('Ice', 1, 1, 3, [['Normal ice', 0, true], ['Less ice', 0], ['No ice', 0]], 'MODIFIER');
    const milk = await group('Milk', 0, 1, 4, [['Fresh milk', 0, true], ['Oat milk', 0.6], ['Soy milk', 0.4]], 'ADDON');
    const extra = await group('Extras', 0, 3, 5, [['Extra shot', 0.5], ['Whipped cream', 0.3], ['Caramel syrup', 0.3]], 'ADDON');

    const coffee = await prisma.category.create({ data: { name: 'Coffee & Tea' } });
    const bakery = await prisma.category.create({ data: { name: 'Bakery' } });
    const drinks: [string, string, number, string[]][] = [
      ['CF-001', 'Americano', 1.8, [size.id, sugar.id, extra.id]],
      ['CF-002', 'Latte', 2.3, [size.id, sugar.id, milk.id, extra.id]],
      ['CF-003', 'Iced Latte', 2.5, [size.id, sugar.id, ice.id, milk.id, extra.id]],
      ['CF-004', 'Cappuccino', 2.3, [size.id, sugar.id, milk.id, extra.id]],
      ['CF-005', 'Iced Matcha Latte', 2.8, [size.id, sugar.id, ice.id, milk.id]],
      ['CF-006', 'Iced Lemon Tea', 1.9, [size.id, sugar.id, ice.id]],
    ];
    for (const [sku, name, price, groups] of drinks) {
      await prisma.product.create({
        data: {
          sku, name, sellPrice: price, costPrice: Math.round(price * 0.3 * 100) / 100, unit: 'cup', trackStock: false, categoryId: coffee.id, onlineAvailable: true,
          modifierGroups: { create: groups.map((groupId, i) => ({ groupId, sortOrder: i })) },
        },
      });
    }
    for (const [sku, name, price] of [['BK-001', 'Butter Croissant', 1.5], ['BK-002', 'Chocolate Muffin', 1.8]] as const) {
      const p = await prisma.product.create({ data: { sku, name, sellPrice: price, costPrice: price * 0.4, unit: 'pcs', categoryId: bakery.id, taxable: true, onlineAvailable: true } });
      for (const st of stores) await prisma.inventory.create({ data: { storeId: st.id, productId: p.id, quantity: 30, reorderLevel: 5 } });
    }
    await prisma.store.update({ where: { code: 'PP01' }, data: { hasKitchen: true, onlineOrdering: true } });

    // Ingredients & supplies (cost per g / ml / piece) with stock in every store
    const ingCat = await prisma.category.create({ data: { name: 'Ingredients' } });
    const ingDefs: [string, string, string, number, number, number][] = [
      // sku, name, unit, cost per unit, stock, reorder level
      ['IN-001', 'Coffee beans', 'g', 0.015, 5000, 1000],
      ['IN-002', 'Fresh milk', 'ml', 0.0016, 20000, 4000],
      ['IN-003', 'Oat milk', 'ml', 0.004, 6000, 1000],
      ['IN-004', 'Soy milk', 'ml', 0.003, 6000, 1000],
      ['IN-005', 'Matcha powder', 'g', 0.08, 1000, 200],
      ['IN-006', 'Lemon tea base', 'ml', 0.002, 10000, 2000],
      ['IN-007', 'Sugar syrup', 'ml', 0.002, 5000, 1000],
      ['IN-008', 'Whipped cream', 'g', 0.01, 2000, 400],
      ['IN-009', 'Caramel syrup', 'ml', 0.006, 2000, 400],
      ['IN-010', 'Cup 12oz', 'pcs', 0.05, 500, 100],
      ['IN-011', 'Cup 16oz', 'pcs', 0.06, 500, 100],
      ['IN-012', 'Lid', 'pcs', 0.02, 1000, 200],
      // bakery
      ['IN-013', 'Flour', 'g', 0.0012, 25000, 5000],
      ['IN-014', 'Butter', 'g', 0.009, 10000, 2000],
      ['IN-015', 'Eggs', 'pcs', 0.12, 120, 30],
      ['IN-016', 'Sugar', 'g', 0.001, 10000, 2000],
      ['IN-017', 'Yeast', 'g', 0.02, 1000, 200],
      ['IN-018', 'Chocolate chips', 'g', 0.012, 3000, 600],
      ['IN-019', 'Muffin cases', 'pcs', 0.02, 500, 100],
    ];
    const ing: Record<string, string> = {};
    for (const [sku, name, unit, cost, stock, reorder] of ingDefs) {
      const p = await prisma.product.create({ data: { sku, name, unit, costPrice: cost, sellPrice: 0, isIngredient: true, categoryId: ingCat.id, taxable: false } });
      ing[name] = p.id;
      for (const st of stores) await prisma.inventory.create({ data: { storeId: st.id, productId: p.id, quantity: stock, reorderLevel: reorder } });
    }
    const recipes: Record<string, [string, number][]> = {
      Americano: [['Coffee beans', 18], ['Sugar syrup', 15], ['Cup 12oz', 1], ['Lid', 1]],
      Latte: [['Coffee beans', 18], ['Fresh milk', 200], ['Sugar syrup', 15], ['Cup 12oz', 1], ['Lid', 1]],
      'Iced Latte': [['Coffee beans', 18], ['Fresh milk', 180], ['Sugar syrup', 20], ['Cup 16oz', 1], ['Lid', 1]],
      Cappuccino: [['Coffee beans', 18], ['Fresh milk', 150], ['Sugar syrup', 15], ['Cup 12oz', 1], ['Lid', 1]],
      'Iced Matcha Latte': [['Matcha powder', 4], ['Fresh milk', 200], ['Sugar syrup', 20], ['Cup 16oz', 1], ['Lid', 1]],
      'Iced Lemon Tea': [['Lemon tea base', 250], ['Sugar syrup', 20], ['Cup 16oz', 1], ['Lid', 1]],
    };
    for (const [drink, items] of Object.entries(recipes)) {
      const d = await prisma.product.findFirstOrThrow({ where: { name: drink, categoryId: coffee.id } });
      await prisma.recipeItem.createMany({ data: items.map(([n, q]) => ({ productId: d.id, ingredientId: ing[n], quantity: q })) });
    }
    // Bakery: made here in batches. The recipe is for one batch; baking uses it, selling takes pieces from stock.
    const bakes: [string, number, number, [string, number][]][] = [
      ['BK-001', 24, 24, [['Flour', 1000], ['Butter', 600], ['Eggs', 2], ['Sugar', 80], ['Yeast', 20]]],
      ['BK-002', 12, 48, [['Flour', 400], ['Sugar', 250], ['Eggs', 4], ['Butter', 150], ['Chocolate chips', 150], ['Muffin cases', 12]]],
    ];
    for (const [sku, batchYield, shelfLifeHours, items] of bakes) {
      const b = await prisma.product.update({ where: { sku }, data: { madeInHouse: true, batchYield, shelfLifeHours } });
      await prisma.recipeItem.createMany({ data: items.map(([n, q]) => ({ productId: b.id, ingredientId: ing[n], quantity: q })) });
    }
    // How options change recipes (for every drink that offers them)
    const opt = async (groupId: string, name: string) => (await prisma.modifierOption.findFirstOrThrow({ where: { groupId, name } })).id;
    const effects: [string, object][] = [
      [await opt(size.id, 'Small'), { type: 'SCALE', percent: -20 }],
      [await opt(size.id, 'Large'), { type: 'SCALE', percent: 30 }],
      [await opt(size.id, 'Large'), { type: 'REPLACE', ingredientId: ing['Cup 12oz'], replaceWithId: ing['Cup 16oz'] }],
      [await opt(sugar.id, '0%'), { type: 'SCALE', ingredientId: ing['Sugar syrup'], percent: -100 }],
      [await opt(sugar.id, '25%'), { type: 'SCALE', ingredientId: ing['Sugar syrup'], percent: -75 }],
      [await opt(sugar.id, '50%'), { type: 'SCALE', ingredientId: ing['Sugar syrup'], percent: -50 }],
      [await opt(sugar.id, '75%'), { type: 'SCALE', ingredientId: ing['Sugar syrup'], percent: -25 }],
      [await opt(milk.id, 'Oat milk'), { type: 'REPLACE', ingredientId: ing['Fresh milk'], replaceWithId: ing['Oat milk'] }],
      [await opt(milk.id, 'Soy milk'), { type: 'REPLACE', ingredientId: ing['Fresh milk'], replaceWithId: ing['Soy milk'] }],
      [await opt(extra.id, 'Extra shot'), { type: 'ADD', ingredientId: ing['Coffee beans'], quantity: 9 }],
      [await opt(extra.id, 'Whipped cream'), { type: 'ADD', ingredientId: ing['Whipped cream'], quantity: 15 }],
      [await opt(extra.id, 'Caramel syrup'), { type: 'ADD', ingredientId: ing['Caramel syrup'], quantity: 15 }],
    ];
    await prisma.modifierEffect.createMany({ data: effects.map(([optionId, e]) => ({ optionId, ...(e as any) })) });
    // Medium is the base recipe, so it has no effect.
    void ice;
    console.log('Online ordering: /order/PP01 (pickup) and /order/PP01?table=5 (table QR).');
    console.log('Café: PP01 is in café mode. Drinks CF-001..CF-006 with Size/Sugar/Ice/Milk/Extras; bakery BK-001 (batch of 24), BK-002 (batch of 12) made in house.');
  }

  console.log(`Seeded ${stores.length} stores, ${n} products, ${customers.length} customers.`);
  // Khmer names (shown when the screen is in Khmer)
  const KHMER_NAMES: Record<string, string> = {
    'Mineral Water 500ml': 'ទឹកសុទ្ធ 500ml', 'Coca-Cola 330ml': 'កូកាកូឡា 330ml', 'Iced Coffee': 'កាហ្វេទឹកកក', 'Green Tea 500ml': 'តែបៃតង 500ml',
    'Orange Juice 1L': 'ទឹកក្រូច 1L', 'Energy Drink 250ml': 'ភេសជ្ជៈប៉ូវកម្លាំង 250ml', 'Beer 330ml': 'ស្រាបៀរ 330ml', 'Soy Milk 250ml': 'ទឹកសណ្តែក 250ml',
    'Potato Chips 70g': 'ដំឡូងបារាំងចៀន 70g', 'Chocolate Bar': 'សូកូឡា', 'Instant Noodles': 'មីកញ្ចប់', 'Biscuits 200g': 'នំប៊ីសគី 200g',
    'Peanuts 150g': 'សណ្តែកដី 150g', 'Dried Mango 100g': 'ស្វាយក្រៀម 100g', Bananas: 'ចេក', Apples: 'ផ្លែប៉ោម', 'Jasmine Rice 5kg': 'អង្ករម្លិះ 5kg',
    'Eggs (10)': 'ពងមាន់ (10)', 'Chicken Breast': 'សាច់ទ្រូងមាន់', 'Bread Loaf': 'នំប៉័ង', 'Laundry Detergent 1kg': 'សាប៊ូបោកខោអាវ 1kg',
    'Dish Soap 500ml': 'សាប៊ូលាងចាន 500ml', 'Toilet Paper (10)': 'ក្រដាសអនាម័យ (10)', 'Trash Bags (30)': 'ថង់សំរាម (30)', 'Light Bulb LED 9W': 'អំពូល LED 9W',
    'Batteries AA (4)': 'ថ្មពិល AA (4)', 'Shampoo 400ml': 'សាប៊ូកក់សក់ 400ml', 'Toothpaste 150g': 'ថ្នាំដុសធ្មេញ 150g', 'Soap Bar': 'សាប៊ូដុំ',
    'Hand Sanitizer 250ml': 'ជែលលាងដៃ 250ml', 'Sunscreen SPF50': 'ឡេការពារកម្តៅថ្ងៃ SPF50', Deodorant: 'ទឹកអប់ក្លៀក',
    Americano: 'អាមេរិកាណូ', Latte: 'ឡាតេ', 'Iced Latte': 'ឡាតេទឹកកក', Cappuccino: 'កាពូឈីណូ', 'Iced Matcha Latte': 'ម៉ាចាឡាតេទឹកកក',
    'Iced Lemon Tea': 'តែក្រូចឆ្មាទឹកកក', 'Butter Croissant': 'នំក្រូសង់ប៊ឺ', 'Chocolate Muffin': 'នំម៉ាហ្វីនសូកូឡា',
  };
  for (const [name, nameKm] of Object.entries(KHMER_NAMES)) await prisma.product.updateMany({ where: { name, nameKm: null }, data: { nameKm } });
  const KHMER_CATEGORIES: Record<string, string> = {
    Beverages: 'ភេសជ្ជៈ', Snacks: 'អាហារសម្រន់', 'Fresh Food': 'អាហារស្រស់', Household: 'គ្រឿងប្រើប្រាស់ក្នុងផ្ទះ', 'Personal Care': 'ថែទាំខ្លួន',
    'Coffee & Tea': 'កាហ្វេ និងតែ', Bakery: 'នំ', Ingredients: 'គ្រឿងផ្សំ',
  };
  for (const [name, nameKm] of Object.entries(KHMER_CATEGORIES)) await prisma.category.updateMany({ where: { name, nameKm: null }, data: { nameKm } });

  // Demo: every store sells every product (services like drinks have no stock row yet)
  await prisma.$executeRaw`
    INSERT INTO inventory (id, store_id, product_id, updated_at)
    SELECT gen_random_uuid(), s.id, p.id, CURRENT_TIMESTAMP FROM stores s CROSS JOIN products p
    ON CONFLICT (store_id, product_id) DO NOTHING`;

  console.log('Login: admin@pos.local / Password@123 (also manager.pp@, manager.sr@, cashier1@, cashier2@, cashier3@)');
  console.log('Manager approval PINs: manager.pp 2580, manager.sr 1397, admin 9024');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
