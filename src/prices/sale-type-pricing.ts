// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Prices per sale type: in a store group, a product can cost more or less when eaten in, taken away or ordered in the
 * app (e.g. dine-in $2.50, take-away $2.40, app $2.60), and so can its sizes and add-ons. Without one, the sale uses
 * the group's walk-in price.
 *
 * Price order at the POS and at checkout: delivery partner price → sale type price → store group price → normal price.
 * Like delivery partner rows, the size / add-on rows of a sale type replace the walk-in rows of that option group, so
 * all the options the group offers are written (an empty box takes the walk-in price at the time it is saved).
 */
import { OrderType, Prisma, SaleType } from '@prisma/client';
import type { PartnerSet } from '../partners/partner-pricing';

type Tx = Prisma.TransactionClient;
const r2 = (n: number) => Math.round(n * 100) / 100;

export const SALE_TYPES: SaleType[] = ['DINE_IN', 'TAKEAWAY', 'APP'];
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

/** A sale type's own prices in a store group, by product (only products with a price or option rows). */
export async function saleTypePricesFor(db: Tx | { saleTypePrice: Tx['saleTypePrice']; saleTypeOption: Tx['saleTypeOption'] }, saleType: SaleType | null, groupId: string | null, productIds: string[]): Promise<Map<string, PartnerSet>> {
  const out = new Map<string, PartnerSet>();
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

/** The walk-in prices of a product in some store groups (the group price and the group's own option rows). */
export async function walkInPrices(tx: Tx, productId: string, sellPrice: number, groups: PricedGroup[], groupIds: string[]): Promise<Map<string, WalkIn>> {
  const [prices, rows] = await Promise.all([
    tx.groupPrice.findMany({ where: { productId, groupId: { in: groupIds } }, select: { groupId: true, price: true } }),
    tx.groupOption.findMany({ where: { productId, groupId: { in: groupIds } }, select: { groupId: true, optionId: true, priceDelta: true, isDefault: true, option: { select: { groupId: true } } } }),
  ]);
  const out = new Map<string, WalkIn>();
  for (const gid of groupIds) {
    const own = rows.filter((r) => r.groupId === gid);
    const options = new Map<string, { delta: number; isDefault: boolean } | null>();
    for (const g of groups) {
      const mine = own.filter((r) => r.option.groupId === g.id);
      for (const o of g.options) {
        const r = mine.find((x) => x.optionId === o.id);
        // a group with own rows offers only those options
        options.set(o.id, mine.length ? (r ? { delta: Number(r.priceDelta), isDefault: r.isDefault } : null) : { delta: o.priceDelta, isDefault: o.isDefault });
      }
    }
    const p = prices.find((x) => x.groupId === gid);
    out.set(gid, { price: p ? Number(p.price) : sellPrice, options });
  }
  return out;
}

export interface SaleTypeRowInput {
  saleType: SaleType;
  groupId: string;
  /** Product without sizes: its price (null = the walk-in price) */
  price?: number | null;
  /** Sized product: the full price of each size (null = the walk-in price; all null = the walk-in prices) */
  sizes?: { optionId: string; price: number | null }[] | null;
  /** Add-on prices (null = the walk-in price; all null in an add-on group = its walk-in prices) */
  addons?: { optionId: string; price: number | null }[] | null;
}

/**
 * Writes sale type price rows inside a transaction (only the rows sent; the parts not sent stay as they are).
 * A sized product keeps its smallest size price as the sale type price and each size as a difference.
 * Bumps the product so POS catalogues reload it.
 */
export async function writeSaleTypePrices(tx: Tx, productId: string, groups: PricedGroup[], walkIn: Map<string, WalkIn>, rows: SaleTypeRowInput[]) {
  const size = groups.find((g) => g.type === 'SIZE') ?? null;
  for (const r of rows) {
    const key = { saleType: r.saleType, groupId: r.groupId, productId };
    const w = walkIn.get(r.groupId)!;
    // price / sizes
    if (size && r.sizes !== undefined) {
      await tx.saleTypeOption.deleteMany({ where: { ...key, option: { groupId: size.id } } });
      const given = new Map((r.sizes ?? []).map((s) => [s.optionId, s.price]));
      if (![...given.values()].some((v) => v !== null)) await tx.saleTypePrice.deleteMany({ where: key });
      else {
        const full = size.options.flatMap((o) => {
          const wo = w.options.get(o.id);
          const v = given.get(o.id) ?? (wo ? r2(w.price + wo.delta) : null);
          return v === null || v === undefined ? [] : [{ optionId: o.id, price: v, isDefault: !!wo?.isDefault }];
        });
        const base = Math.min(...full.map((s) => s.price));
        await tx.saleTypePrice.upsert({ where: { saleType_groupId_productId: key }, create: { ...key, price: base }, update: { price: base } });
        const defaultId = full.find((s) => s.isDefault)?.optionId ?? full[0].optionId;
        await tx.saleTypeOption.createMany({ data: full.map((s) => ({ ...key, optionId: s.optionId, priceDelta: r2(s.price - base), isDefault: s.optionId === defaultId })) });
      }
    } else if (!size && r.price !== undefined) {
      if (r.price === null) await tx.saleTypePrice.deleteMany({ where: key });
      else await tx.saleTypePrice.upsert({ where: { saleType_groupId_productId: key }, create: { ...key, price: r.price }, update: { price: r.price } });
    }
    // add-ons: each add-on group sent is written whole (or removed when all its boxes are empty)
    if (r.addons) {
      const given = new Map(r.addons.map((a) => [a.optionId, a.price]));
      for (const g of groups.filter((x) => x.type === 'ADDON' && x.options.some((o) => given.has(o.id)))) {
        await tx.saleTypeOption.deleteMany({ where: { ...key, option: { groupId: g.id } } });
        if (!g.options.some((o) => given.get(o.id) != null)) continue;
        const data = g.options.flatMap((o) => {
          const wo = w.options.get(o.id);
          const v = given.get(o.id) ?? wo?.delta ?? null;
          return wo === null || v === null ? [] : [{ ...key, optionId: o.id, priceDelta: v, isDefault: !!wo?.isDefault }];
        });
        if (data.length) await tx.saleTypeOption.createMany({ data });
      }
    }
  }
  await tx.product.update({ where: { id: productId }, data: { updatedAt: new Date() } });
}
