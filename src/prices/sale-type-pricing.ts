// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Prices per sale type: in a store group, a product can cost more or less when eaten in or taken away (e.g. dine-in
 * $2.50, take-away $2.40), and so can its sizes and add-ons. Without one, the sale uses the group's walk-in price.
 * App orders (BROWN App, online ordering) use the BROWN APP price group, the same in every store.
 *
 * Price order at the POS and at checkout: delivery partner price → sale type price (or BROWN APP) → the store group's
 * price group → normal price.
 * Like delivery partner rows, the size / add-on rows of a sale type replace the walk-in rows of that option group, so
 * all the options the group offers are written (an empty box takes the walk-in price at the time it is saved).
 */
import { OrderType, Prisma, SaleType } from '@prisma/client';
import type { PartnerSet } from '../partners/partner-pricing';

type Tx = Prisma.TransactionClient;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** The sale types priced per store group (app orders use the BROWN APP price group instead) */
export const SALE_TYPES: SaleType[] = ['DINE_IN', 'TAKEAWAY'];
export const SALE_TYPE_LABEL: Record<SaleType, string> = { DINE_IN: 'Dine-in', TAKEAWAY: 'Take-away', APP: 'App' };

/**
 * The sale type whose prices a sale uses: app orders (online ordering) use the app price, dine-in and take-away their
 * own; delivery partner orders use the partner's prices, other order types (retail, pickup at the counter) none.
 */
export function saleTypeOf(o: { partner?: boolean; online?: boolean; orderType?: OrderType | null }): SaleType | null {
  if (o.partner) return null;
  if (o.online) return 'APP';
  if (o.orderType === 'DINE_IN') return 'DINE_IN';
  if (o.orderType === 'TAKEAWAY') return 'TAKEAWAY';
  return null;
}

type Db = Tx | { saleTypePrice: Tx['saleTypePrice']; saleTypeOption: Tx['saleTypeOption']; groupPrice: Tx['groupPrice']; groupOption: Tx['groupOption'] };

/**
 * A sale type's own prices, by product (only products with a price or option rows): dine-in and take-away in the
 * store group; app orders the BROWN APP price group's (any store).
 */
export async function saleTypePricesFor(db: Db, saleType: SaleType | null, groupId: string | null, productIds: string[]): Promise<Map<string, PartnerSet>> {
  const out = new Map<string, PartnerSet>();
  if (saleType === 'APP') return appPricesFor(db, productIds);
  if (!saleType || !groupId || !productIds.length) return out;
  const [prices, options] = await Promise.all([
    db.saleTypePrice.findMany({ where: { saleType, groupId, productId: { in: productIds } }, select: { productId: true, price: true } }),
    db.saleTypeOption.findMany({
      where: { saleType, groupId, productId: { in: productIds }, option: { group: { type: { not: 'MODIFIER' } } } },
      select: { productId: true, optionId: true, priceDelta: true, isDefault: true, option: { select: { groupId: true } } },
    }),
  ]);
  const get = (id: string) => out.get(id) ?? (out.set(id, { price: null, options: [] }), out.get(id)!);
  for (const p of prices) get(p.productId).price = p.price;
  for (const o of options) get(o.productId).options.push({ optionId: o.optionId, groupId: o.option.groupId, price: o.priceDelta, isDefault: o.isDefault });
  return out;
}

/** The BROWN APP price group's prices, by product (only products with a price or size / add-on rows) */
export async function appPricesFor(db: Db, productIds: string[]): Promise<Map<string, PartnerSet>> {
  const out = new Map<string, PartnerSet>();
  if (!productIds.length) return out;
  const app = { kind: 'APP' as const };
  const [prices, options] = await Promise.all([
    db.groupPrice.findMany({ where: { priceGroup: app, productId: { in: productIds } }, select: { productId: true, price: true } }),
    db.groupOption.findMany({
      where: { priceGroup: app, productId: { in: productIds }, option: { group: { type: { not: 'MODIFIER' } } } },
      select: { productId: true, optionId: true, priceDelta: true, isDefault: true, option: { select: { groupId: true } } },
    }),
  ]);
  const get = (id: string) => out.get(id) ?? (out.set(id, { price: null, options: [] }), out.get(id)!);
  for (const p of prices) get(p.productId).price = p.price;
  for (const o of options) get(o.productId).options.push({ optionId: o.optionId, groupId: o.option.groupId, price: o.priceDelta, isDefault: o.isDefault });
  return out;
}

/** An option group the product offers, with its options: size or add-on (a modifier has no price). */
export interface PricedGroup { id: string; name: string; type: 'SIZE' | 'ADDON'; options: { id: string; name: string; priceDelta: number; isDefault: boolean }[] }

/** What a store group sells the product at for walk-in customers: its price, and each size / add-on option's price. */
export interface WalkIn {
  price: number;
  /** option id → price difference (null = this group does not offer it) */
  options: Map<string, { delta: number; isDefault: boolean } | null>;
}

/** The product's size and add-on groups (sizes limited to the ones the product uses, like the size price table). */
export async function pricedGroups(tx: Tx, productId: string, size: { id: string; name: string; options: { id: string; name: string; priceDelta: Prisma.Decimal; isDefault: boolean }[] } | null): Promise<PricedGroup[]> {
  const links = await tx.productModifierGroup.findMany({
    where: { productId, group: { isActive: true, type: 'ADDON' } },
    orderBy: { sortOrder: 'asc' },
    select: { group: { select: { id: true, name: true, options: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { id: true, name: true, priceDelta: true, isDefault: true } } } } },
  });
  const num = (o: { id: string; name: string; priceDelta: Prisma.Decimal; isDefault: boolean }) => ({ ...o, priceDelta: Number(o.priceDelta) });
  return [
    ...(size ? [{ id: size.id, name: size.name, type: 'SIZE' as const, options: size.options.map(num) }] : []),
    ...links.filter((l) => l.group.options.length).map((l) => ({ id: l.group.id, name: l.group.name, type: 'ADDON' as const, options: l.group.options.map(num) })),
  ];
}

/**
 * The walk-in prices of a product in some store groups (their price group's price and option rows; a store group
 * without a price group: the normal prices).
 */
export async function walkInPrices(tx: Tx, productId: string, sellPrice: number, groups: PricedGroup[], groupIds: string[]): Promise<Map<string, WalkIn>> {
  const links = await tx.storeGroup.findMany({ where: { id: { in: groupIds } }, select: { id: true, priceGroupId: true } });
  const pgOf = new Map(links.map((l) => [l.id, l.priceGroupId]));
  const pgIds = [...new Set(links.flatMap((l) => (l.priceGroupId ? [l.priceGroupId] : [])))];
  const [prices, rows] = await Promise.all([
    tx.groupPrice.findMany({ where: { productId, priceGroupId: { in: pgIds } }, select: { priceGroupId: true, price: true } }),
    tx.groupOption.findMany({ where: { productId, priceGroupId: { in: pgIds } }, select: { priceGroupId: true, optionId: true, priceDelta: true, isDefault: true, option: { select: { groupId: true } } } }),
  ]);
  const out = new Map<string, WalkIn>();
  for (const gid of groupIds) {
    const pg = pgOf.get(gid) ?? null;
    const own = rows.filter((r) => r.priceGroupId === pg);
    const options = new Map<string, { delta: number; isDefault: boolean } | null>();
    for (const g of groups) {
      const mine = own.filter((r) => r.option.groupId === g.id);
      for (const o of g.options) {
        const r = mine.find((x) => x.optionId === o.id);
        // a group with own rows offers only those options
        options.set(o.id, mine.length ? (r ? { delta: Number(r.priceDelta), isDefault: r.isDefault } : null) : { delta: o.priceDelta, isDefault: o.isDefault });
      }
    }
    const p = prices.find((x) => x.priceGroupId === pg);
    out.set(gid, { price: p ? Number(p.price) : sellPrice, options });
  }
  return out;
}

export interface SaleTypeRowInput {
  /** APP: the BROWN APP price group (groupId is not used) */
  saleType: SaleType;
  groupId?: string;
  /** Product without sizes: its price (null = the walk-in price) */
  price?: number | null;
  /** Sized product: the full price of each size (null = the walk-in price; all null = the walk-in prices) */
  sizes?: { optionId: string; price: number | null }[] | null;
  /** Add-on prices (null = the walk-in price; all null in an add-on group = its walk-in prices) */
  addons?: { optionId: string; price: number | null }[] | null;
}

/** Where one row's prices are kept: a sale type in a store group, or the BROWN APP price group */
interface RowStore {
  delPrice(): Promise<unknown>;
  setPrice(price: number): Promise<unknown>;
  /** remove the rows of one option group */
  delOptions(optionGroupId: string): Promise<unknown>;
  addOptions(rows: { optionId: string; priceDelta: number; isDefault: boolean }[]): Promise<unknown>;
}

function saleTypeStore(tx: Tx, saleType: SaleType, groupId: string, productId: string): RowStore {
  const key = { saleType, groupId, productId };
  return {
    delPrice: () => tx.saleTypePrice.deleteMany({ where: key }),
    setPrice: (price) => tx.saleTypePrice.upsert({ where: { saleType_groupId_productId: key }, create: { ...key, price }, update: { price } }),
    delOptions: (optionGroupId) => tx.saleTypeOption.deleteMany({ where: { ...key, option: { groupId: optionGroupId } } }),
    addOptions: (rows) => tx.saleTypeOption.createMany({ data: rows.map((r) => ({ ...key, ...r })) }),
  };
}

function priceGroupStore(tx: Tx, priceGroupId: string, productId: string): RowStore {
  const key = { priceGroupId, productId };
  return {
    delPrice: () => tx.groupPrice.deleteMany({ where: key }),
    setPrice: (price) => tx.groupPrice.upsert({ where: { priceGroupId_productId: key }, create: { ...key, price }, update: { price } }),
    delOptions: (optionGroupId) => tx.groupOption.deleteMany({ where: { ...key, option: { groupId: optionGroupId } } }),
    addOptions: (rows) => tx.groupOption.createMany({ data: rows.map((r) => ({ ...key, ...r })) }),
  };
}

/** The BROWN APP price group's id */
export async function appPriceGroupId(db: Tx | { priceGroup: Tx['priceGroup'] }) {
  const g = await db.priceGroup.findFirst({ where: { kind: 'APP' }, select: { id: true } });
  if (!g) throw new Error('The BROWN APP price group is missing: run the database migrations');
  return g.id;
}

/** The product's normal prices as a walk-in set (for BROWN APP, which is the same in every store) */
export function normalWalkIn(sellPrice: number, groups: PricedGroup[]): WalkIn {
  return { price: sellPrice, options: new Map(groups.flatMap((g) => g.options.map((o) => [o.id, { delta: o.priceDelta, isDefault: o.isDefault }] as const))) };
}

/**
 * Writes sale type price rows inside a transaction (only the rows sent; the parts not sent stay as they are).
 * walkIn: by store group id, plus 'APP' for the BROWN APP row (the normal prices). A sized product keeps its
 * smallest size price as the row's price and each size as a difference. Bumps the product so POS catalogues reload it.
 */
export async function writeSaleTypePrices(tx: Tx, productId: string, groups: PricedGroup[], walkIn: Map<string, WalkIn>, rows: SaleTypeRowInput[]) {
  const size = groups.find((g) => g.type === 'SIZE') ?? null;
  const appId = rows.some((r) => r.saleType === 'APP') ? await appPriceGroupId(tx) : null;
  for (const r of rows) {
    const app = r.saleType === 'APP';
    const st = app ? priceGroupStore(tx, appId!, productId) : saleTypeStore(tx, r.saleType, r.groupId!, productId);
    const w = walkIn.get(app ? 'APP' : r.groupId!)!;
    // price / sizes
    if (size && r.sizes !== undefined) {
      await st.delOptions(size.id);
      const given = new Map((r.sizes ?? []).map((s) => [s.optionId, s.price]));
      if (![...given.values()].some((v) => v !== null)) await st.delPrice();
      else {
        const full = size.options.flatMap((o) => {
          const wo = w.options.get(o.id);
          const v = given.get(o.id) ?? (wo ? r2(w.price + wo.delta) : null);
          return v === null || v === undefined ? [] : [{ optionId: o.id, price: v, isDefault: !!wo?.isDefault }];
        });
        const base = Math.min(...full.map((s) => s.price));
        await st.setPrice(base);
        const defaultId = full.find((s) => s.isDefault)?.optionId ?? full[0].optionId;
        await st.addOptions(full.map((s) => ({ optionId: s.optionId, priceDelta: r2(s.price - base), isDefault: s.optionId === defaultId })));
      }
    } else if (!size && r.price !== undefined) {
      if (r.price === null) await st.delPrice();
      else await st.setPrice(r.price);
    }
    // add-ons: each add-on group sent is written whole (or removed when all its boxes are empty)
    if (r.addons) {
      const given = new Map(r.addons.map((a) => [a.optionId, a.price]));
      for (const g of groups.filter((x) => x.type === 'ADDON' && x.options.some((o) => given.has(o.id)))) {
        await st.delOptions(g.id);
        if (!g.options.some((o) => given.get(o.id) != null)) continue;
        const data = g.options.flatMap((o) => {
          const wo = w.options.get(o.id);
          const v = given.get(o.id) ?? wo?.delta ?? null;
          return wo === null || v === null ? [] : [{ optionId: o.id, priceDelta: v, isDefault: !!wo?.isDefault }];
        });
        if (data.length) await st.addOptions(data);
      }
    }
  }
  await tx.product.update({ where: { id: productId }, data: { updatedAt: new Date() } });
}
