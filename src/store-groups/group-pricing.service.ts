// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Prices by price group. Prices are set only on price groups (Price groups page, product prices):
 *  - STORE price groups (e.g. AIRPORT-P) are selected by store groups; several store groups can select one.
 *  - ALL-P (kind ALL): every store whose store group selects no price group (or with no store group), and the
 *    fallback for a product missing in the selected price group.
 *  - DP-P (kind PARTNER) and BROWN APP (kind APP): delivery partner and BROWN App orders, the same in every store
 *    (see partners/partner-pricing.ts). They are not copied to stores.
 *
 * A store's walk-in price: its store group's price group → ALL-P → normal price. It is copied into each store's
 * inventory.price_override and product_options rows, which the POS, sales, online ordering and price history read:
 *  - price_override: a database trigger (shared_price_groups migration) always sets it.
 *  - product_options: sync() rewrites them (per option group: the selected price group's rows, else ALL-P's).
 */
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PriceGroupKind, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

type Tx = Prisma.TransactionClient;
type Db = Tx | PrismaService;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** The ALL-P price group's id */
export async function allPriceGroupId(db: Pick<Db, 'priceGroup'>): Promise<string> {
  const g = await db.priceGroup.findFirst({ where: { kind: 'ALL' }, select: { id: true } });
  if (!g) throw new Error('The ALL-P price group is missing: run the database migrations');
  return g.id;
}

/**
 * The price group of each id: a price group id is kept; a store group id gives the price group it selects (none:
 * ALL-P). Unknown ids are left out.
 */
export async function resolvePriceGroups(db: Db, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const uniq = [...new Set(ids)];
  if (!uniq.length) return out;
  const [pgs, sgs] = await Promise.all([
    db.priceGroup.findMany({ where: { id: { in: uniq } }, select: { id: true } }),
    db.storeGroup.findMany({ where: { id: { in: uniq } }, select: { id: true, priceGroupId: true } }),
  ]);
  for (const g of pgs) out.set(g.id, g.id);
  if (sgs.some((g) => !g.priceGroupId)) {
    const all = await allPriceGroupId(db);
    for (const g of sgs) out.set(g.id, g.priceGroupId ?? all);
  } else for (const g of sgs) out.set(g.id, g.priceGroupId!);
  return out;
}

/** The price groups a store group may select: walk-in ones (STORE) and ALL-P */
export const SELECTABLE: PriceGroupKind[] = ['STORE', 'ALL'];

/**
 * A store group selects a price group (null: none, its stores use ALL-P). Several store groups can select the same
 * one; DP-P and BROWN APP cannot be selected. Its stores get the new prices.
 */
export async function assignPriceGroup(tx: Tx, pricing: { syncStoreGroups(tx: Tx, ids: string[]): Promise<void> }, storeGroupId: string, priceGroupId: string | null) {
  if (priceGroupId) {
    const pg = await tx.priceGroup.findUnique({ where: { id: priceGroupId }, select: { name: true, kind: true } });
    if (!pg) throw new BadRequestException('Price group not found');
    if (!SELECTABLE.includes(pg.kind)) throw new BadRequestException(`${pg.name} is for ${pg.kind === 'APP' ? 'BROWN App' : 'delivery partner'} orders in every store: a store group cannot select it`);
  }
  const g = await tx.storeGroup.update({ where: { id: storeGroupId }, data: { priceGroupId }, select: { priceGroupId: true } });
  await pricing.syncStoreGroups(tx, [storeGroupId]);
  return g;
}

/** Every price group (walk-in ones by name, then ALL-P, DP-P, BROWN APP) with the store groups selecting it and one product's rows */
export function listPriceGroups(db: Db, productId: string) {
  return db.priceGroup.findMany({
    orderBy: [{ kind: 'asc' }, { name: 'asc' }],
    select: {
      id: true, code: true, name: true, kind: true,
      storeGroups: { orderBy: { name: 'asc' }, select: { id: true, name: true, _count: { select: { stores: true } } } },
      prices: { where: { productId }, select: { price: true } },
      options: { where: { productId }, select: { optionId: true, priceDelta: true, isDefault: true } },
    },
  });
}

/** How a price group is shown in the price lists: groupId is the price group's id */
export const priceGroupHead = (g: { id: string; code: string; name: string; kind: PriceGroupKind; storeGroups: { id: string; name: string; _count: { stores: number } }[] }) => ({
  groupId: g.id, code: g.code, name: g.name, kind: g.kind,
  storeGroups: g.storeGroups.map((s) => s.name),
  stores: g.storeGroups.reduce((t, s) => t + s._count.stores, 0),
});

/** A product's prices in a store or price group: own price (null = falls through) and own option rows */
interface PriceSet { price: number | null; options: { optionId: string; groupId: string; priceDelta: number; isDefault: boolean }[] }
const same = (a: PriceSet, b: PriceSet) => {
  if ((a.price === null) !== (b.price === null) || (a.price !== null && Math.abs(a.price - b.price!) > 0.004)) return false;
  if (a.options.length !== b.options.length) return false;
  const k = (o: PriceSet['options'][number]) => `${o.optionId}:${r2(o.priceDelta)}:${o.isDefault}`;
  const bs = new Set(b.options.map(k));
  return a.options.every((o) => bs.has(k(o)));
};

export interface JoinDifference {
  productId: string; sku: string; name: string;
  store: string; group: string;
}

@Injectable()
export class GroupPricingService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Copies the prices to the given stores (all their products, or only some): price_override follows the trigger
   * (store group's price group → ALL-P → normal), product_options are rewritten per option group from the selected
   * price group, else from ALL-P.
   */
  async sync(tx: Tx, storeIds: string[], productIds?: string[]) {
    if (!storeIds.length || (productIds && !productIds.length)) return;
    const prod = productIds ? Prisma.sql`AND product_id = ANY(${productIds}::uuid[])` : Prisma.empty;
    const gprod = productIds ? Prisma.sql`AND go.product_id = ANY(${productIds}::uuid[])` : Prisma.empty;
    // updated_at changes so the POS screens download the new prices
    await tx.$executeRaw`UPDATE inventory SET price_override = price_override, updated_at = now() WHERE store_id = ANY(${storeIds}::uuid[]) ${prod}`;
    await tx.$executeRaw`DELETE FROM product_options WHERE store_id = ANY(${storeIds}::uuid[]) ${prod}`;
    await tx.$executeRaw`
      WITH st AS (
        SELECT s.id AS store_id, sg.price_group_id AS pg FROM stores s LEFT JOIN store_groups sg ON sg.id = s.group_id
        WHERE s.id = ANY(${storeIds}::uuid[])
      ), allp AS (SELECT id FROM price_groups WHERE kind = 'ALL' LIMIT 1)
      INSERT INTO product_options (id, product_id, option_id, store_id, price_delta, is_default, updated_at)
      SELECT gen_random_uuid(), go.product_id, go.option_id, st.store_id, go.price_delta, go.is_default, now()
      FROM group_options go JOIN st ON go.price_group_id = st.pg
      WHERE true ${gprod}
      UNION ALL
      SELECT gen_random_uuid(), go.product_id, go.option_id, st.store_id, go.price_delta, go.is_default, now()
      FROM group_options go JOIN allp ON go.price_group_id = allp.id JOIN modifier_options mo ON mo.id = go.option_id
      CROSS JOIN st
      WHERE st.pg IS DISTINCT FROM allp.id ${gprod}
        AND NOT EXISTS (
          SELECT 1 FROM group_options g2 JOIN modifier_options m2 ON m2.id = g2.option_id
          WHERE g2.price_group_id = st.pg AND g2.product_id = go.product_id AND m2.group_id = mo.group_id)`;
    // products whose options changed but whose inventory row did not: bump the product so the POS reloads it
    if (productIds) await tx.product.updateMany({ where: { id: { in: productIds } }, data: { updatedAt: new Date() } });
  }

  /** Copies prices to every store of some store groups */
  async syncStoreGroups(tx: Tx, storeGroupIds: string[], productIds?: string[]) {
    const stores = await tx.store.findMany({ where: { groupId: { in: storeGroupIds } }, select: { id: true } });
    await this.sync(tx, stores.map((s) => s.id), productIds);
  }

  /**
   * Copies prices after price groups changed: the stores whose prices come from them. ALL-P is every store's
   * fallback, so every store. DP-P and BROWN APP are read at the sale: only the products are bumped for the POS.
   */
  async syncPriceGroups(tx: Tx, priceGroupIds: string[], productIds?: string[]) {
    const pgs = await tx.priceGroup.findMany({ where: { id: { in: priceGroupIds } }, select: { id: true, kind: true } });
    if (pgs.some((g) => g.kind === 'ALL')) {
      const stores = await tx.store.findMany({ select: { id: true } });
      await this.sync(tx, stores.map((s) => s.id), productIds);
      return;
    }
    const walkIn = pgs.filter((g) => g.kind === 'STORE').map((g) => g.id);
    if (walkIn.length) {
      const stores = await tx.store.findMany({ where: { group: { priceGroupId: { in: walkIn } } }, select: { id: true } });
      await this.sync(tx, stores.map((s) => s.id), productIds);
    }
    if (productIds?.length && pgs.some((g) => g.kind === 'PARTNER' || g.kind === 'APP')) {
      await tx.product.updateMany({ where: { id: { in: productIds } }, data: { updatedAt: new Date() } });
    }
  }

  /**
   * The price a row of this price group falls back to when it has none: ALL-P's (else normal) for a walk-in price
   * group, the normal price for ALL-P. DP-P and BROWN APP fall back to each store's walk-in price: null (no single value).
   */
  async fallbackPrice(db: Db, priceGroupId: string, productId: string, sellPrice: number): Promise<number | null> {
    const pg = await db.priceGroup.findUnique({ where: { id: priceGroupId }, select: { kind: true } });
    if (!pg || pg.kind === 'PARTNER' || pg.kind === 'APP') return null;
    if (pg.kind === 'ALL') return sellPrice;
    const all = await db.groupPrice.findFirst({ where: { productId, priceGroup: { kind: 'ALL' } }, select: { price: true } });
    return all ? Number(all.price) : sellPrice;
  }

  /**
   * Sets a product's own price in price groups (null = none: falls back, see fallbackPrice; a price equal to the
   * fallback is not kept either). groupId: a price group, or a store group (the price group it selects).
   * Inside a transaction; copies to the stores.
   */
  async writePrices(tx: Tx, productId: string, sellPrice: number, groups: { groupId: string; price: number | null }[]) {
    const pgOf = await resolvePriceGroups(tx, groups.map((g) => g.groupId));
    for (const g of groups) {
      const priceGroupId = pgOf.get(g.groupId);
      if (!priceGroupId) throw new BadRequestException('Price group not found');
      const fallback = g.price === null ? null : await this.fallbackPrice(tx, priceGroupId, productId, sellPrice);
      if (g.price === null || (fallback !== null && Math.abs(g.price - fallback) < 0.005)) await tx.groupPrice.deleteMany({ where: { priceGroupId, productId } });
      else await tx.groupPrice.upsert({ where: { priceGroupId_productId: { priceGroupId, productId } }, create: { priceGroupId, productId, price: g.price }, update: { price: g.price } });
    }
    await this.syncPriceGroups(tx, [...pgOf.values()], [productId]);
  }

  /** The product's price in every price group (own price, or null = falls back) */
  async productPrices(productId: string) {
    const [product, groups] = await Promise.all([
      this.prisma.product.findUnique({ where: { id: productId }, select: { sellPrice: true } }),
      listPriceGroups(this.prisma, productId),
    ]);
    if (!product) throw new NotFoundException('Product not found');
    return {
      normal: Number(product.sellPrice),
      groups: groups.map((g) => ({ ...priceGroupHead(g), price: g.prices[0] ? Number(g.prices[0].price) : null })),
    };
  }

  /** A store's prices now (what its POS sells at) */
  private async storeSets(db: Db, storeId: string) {
    const [inv, opts] = await Promise.all([
      db.inventory.findMany({ where: { storeId }, select: { productId: true, priceOverride: true } }),
      db.productOption.findMany({ where: { storeId }, select: { productId: true, optionId: true, priceDelta: true, isDefault: true, option: { select: { groupId: true } } } }),
    ]);
    return this.sets(inv.map((i) => ({ productId: i.productId, price: i.priceOverride })), opts);
  }

  /** What a store in this store group would sell at: its price group's rows, else ALL-P's (per option group) */
  private async groupSets(db: Db, storeGroupId: string | null) {
    const g = storeGroupId ? await db.storeGroup.findUnique({ where: { id: storeGroupId }, select: { priceGroupId: true } }) : null;
    const all = await allPriceGroupId(db);
    const pg = g?.priceGroupId ?? all;
    const rows = async (priceGroupId: string) => Promise.all([
      db.groupPrice.findMany({ where: { priceGroupId }, select: { productId: true, price: true } }),
      db.groupOption.findMany({ where: { priceGroupId }, select: { productId: true, optionId: true, priceDelta: true, isDefault: true, option: { select: { groupId: true } } } }),
    ]);
    const own = this.sets(...(await rows(pg)));
    if (pg === all) return own;
    const base = this.sets(...(await rows(all)));
    for (const [id, b] of base) {
      const o = own.get(id);
      if (!o) { own.set(id, b); continue; }
      if (o.price === null) o.price = b.price;
      const ownGroups = new Set(o.options.map((x) => x.groupId));
      o.options.push(...b.options.filter((x) => !ownGroups.has(x.groupId)));
    }
    return own;
  }

  private sets(prices: { productId: string; price: Prisma.Decimal | null }[], opts: { productId: string; optionId: string; priceDelta: Prisma.Decimal; isDefault: boolean; option: { groupId: string } }[]) {
    const m = new Map<string, PriceSet>();
    const get = (id: string) => m.get(id) ?? (m.set(id, { price: null, options: [] }), m.get(id)!);
    for (const p of prices) if (p.price !== null) get(p.productId).price = Number(p.price);
    for (const o of opts) get(o.productId).options.push({ optionId: o.optionId, groupId: o.option.groupId, priceDelta: Number(o.priceDelta), isDefault: o.isDefault });
    return m;
  }

  /**
   * Before a store moves to a store group (or out of any: ALL-P): the products whose price in the store will change.
   * Nothing is copied from the store: prices are only set on price groups.
   */
  async joinDifferences(storeId: string, storeGroupId: string | null): Promise<{ differences: JoinDifference[] }> {
    const store = await this.prisma.store.findUnique({ where: { id: storeId }, select: { groupId: true } });
    if (!store) throw new NotFoundException('Store not found');
    if (store.groupId === storeGroupId) return { differences: [] };
    if (storeGroupId && !(await this.prisma.storeGroup.count({ where: { id: storeGroupId } }))) throw new NotFoundException('Store group not found');
    const [st, gr] = await Promise.all([this.storeSets(this.prisma, storeId), this.groupSets(this.prisma, storeGroupId)]);
    const empty: PriceSet = { price: null, options: [] };
    const ids = [...new Set([...st.keys(), ...gr.keys()])].filter((id) => !same(st.get(id) ?? empty, gr.get(id) ?? empty));
    if (!ids.length) return { differences: [] };
    const [products, optNames] = await Promise.all([
      this.prisma.product.findMany({ where: { id: { in: ids }, isIngredient: false, inventory: { some: { storeId, isListed: true } } }, select: { id: true, sku: true, name: true, sellPrice: true }, orderBy: { name: 'asc' } }),
      this.prisma.modifierOption.findMany({ where: { id: { in: [...st.values(), ...gr.values()].flatMap((s) => s.options.map((o) => o.optionId)) } }, select: { id: true, name: true } }),
    ]);
    const nameOf = new Map(optNames.map((o) => [o.id, o.name]));
    const describe = (s: PriceSet | undefined, normal: number) => {
      const base = s?.price ?? normal;
      const head = s?.price == null ? `$${base.toFixed(2)} (normal)` : `$${base.toFixed(2)}`;
      const sizes = (s?.options ?? []).filter((o) => o.priceDelta !== 0 || s!.options.length > 1).map((o) => `${nameOf.get(o.optionId) ?? '?'} $${(base + o.priceDelta).toFixed(2)}`);
      return sizes.length ? `${head} · ${sizes.join(', ')}` : head;
    };
    return {
      differences: products.map((p) => ({ productId: p.id, sku: p.sku, name: p.name, store: describe(st.get(p.id), Number(p.sellPrice)), group: describe(gr.get(p.id), Number(p.sellPrice)) })),
    };
  }

  /** Puts a store in a store group (or out of any group: ALL-P). It takes that group's prices. */
  async setStoreGroup(tx: Tx, storeId: string, groupId: string | null) {
    const store = await tx.store.findUnique({ where: { id: storeId }, select: { groupId: true } });
    if (!store) throw new NotFoundException('Store not found');
    if (store.groupId === groupId) return;
    if (groupId && !(await tx.storeGroup.count({ where: { id: groupId } }))) throw new NotFoundException('Store group not found');
    await tx.store.update({ where: { id: storeId }, data: { groupId } });
    await this.sync(tx, [storeId]);
  }

  async assertGroup(groupId: string) {
    const g = await this.prisma.storeGroup.findUnique({ where: { id: groupId }, select: { id: true, code: true, name: true } });
    if (!g) throw new BadRequestException('Store group not found');
    return g;
  }
}
