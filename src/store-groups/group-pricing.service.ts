// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Prices by price group. A store is in at most one store group; a store group uses one price group (e.g. ROASTERY
 * PARK), whose prices (and size / option prices) are the prices in all its stores. A product without a price there
 * sells at its normal price. The APP price group (BROWN APP) has no stores: it prices BROWN App orders (see
 * sale-type-pricing.ts).
 *
 * The price group's prices are copied into each member store's inventory.price_override and product_options rows, which the
 * POS, sales, online ordering and price history read, so those need no change:
 *  - price_override: a database trigger (store_groups migration) always sets it to the group price.
 *  - product_options: sync() rewrites them from group_options.
 */
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

type Tx = Prisma.TransactionClient;
const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The price group of each id: a price group id is kept, a store group id gives the store group's price group
 * (create: a store group without one gets a new one with its code and name). Unknown ids are left out.
 */
export async function resolvePriceGroups(tx: Tx | PrismaService, ids: string[], create = true): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const uniq = [...new Set(ids)];
  if (!uniq.length) return out;
  const [pgs, sgs] = await Promise.all([
    tx.priceGroup.findMany({ where: { id: { in: uniq } }, select: { id: true } }),
    tx.storeGroup.findMany({ where: { id: { in: uniq } }, select: { id: true, code: true, name: true, priceGroupId: true } }),
  ]);
  for (const g of pgs) out.set(g.id, g.id);
  for (const g of sgs) {
    if (g.priceGroupId) { out.set(g.id, g.priceGroupId); continue; }
    if (!create) continue;
    out.set(g.id, (await newPriceGroupFor(tx, g)).id);
  }
  return out;
}

/**
 * Gives a store group a price group (null: none, its stores go back to the normal prices). The price group must be a
 * STORE one and not used by another store group. Its stores get the new prices.
 */
export async function assignPriceGroup(tx: Tx, pricing: { syncGroup(tx: Tx, ids: string[]): Promise<void> }, storeGroupId: string, priceGroupId: string | null) {
  if (priceGroupId) {
    const pg = await tx.priceGroup.findUnique({ where: { id: priceGroupId }, select: { name: true, kind: true, storeGroup: { select: { id: true, name: true } } } });
    if (!pg) throw new BadRequestException('Price group not found');
    if (pg.kind !== 'STORE') throw new BadRequestException(`${pg.name} prices BROWN App orders: it cannot be given to a store group`);
    if (pg.storeGroup && pg.storeGroup.id !== storeGroupId) throw new ConflictException(`Price group ${pg.name} is already used by store group "${pg.storeGroup.name}"`);
  }
  const g = await tx.storeGroup.update({ where: { id: storeGroupId }, data: { priceGroupId }, select: { priceGroupId: true } });
  await pricing.syncGroup(tx, [storeGroupId]);
  return g;
}

/** A new price group for a store group that has none (its code and name; a number added when taken) */
export async function newPriceGroupFor(tx: Tx | PrismaService, g: { id: string; code: string; name: string }) {
  for (let n = 1; ; n++) {
    const code = n === 1 ? g.code : `${g.code.slice(0, 17)}-${n}`;
    const name = n === 1 ? g.name : `${g.name.slice(0, 74)} (${n})`;
    if (await tx.priceGroup.count({ where: { OR: [{ code }, { name }] } })) continue;
    const pg = await tx.priceGroup.create({ data: { code, name } });
    await tx.storeGroup.update({ where: { id: g.id }, data: { priceGroupId: pg.id } });
    return pg;
  }
}

/** A product's prices in a store or a group: own price (null = normal) and own option rows (none = normal options) */
interface PriceSet { price: number | null; options: { optionId: string; priceDelta: number; isDefault: boolean }[] }
const same = (a: PriceSet, b: PriceSet) => {
  if ((a.price === null) !== (b.price === null) || (a.price !== null && Math.abs(a.price - b.price!) > 0.004)) return false;
  if (a.options.length !== b.options.length) return false;
  const k = (o: PriceSet['options'][number]) => `${o.optionId}:${r2(o.priceDelta)}:${o.isDefault}`;
  const bs = new Set(b.options.map(k));
  return a.options.every((o) => bs.has(k(o)));
};

/** A store group's stores and its price group's rows, to tell an empty group */
const GROUP_COUNTS = { _count: { select: { stores: true } }, priceGroup: { select: { _count: { select: { prices: true, options: true } } } } } as const;
const isEmptyGroup = (g: { _count: { stores: number }; priceGroup: { _count: { prices: number; options: number } } | null }) =>
  !g._count.stores && !g.priceGroup?._count.prices && !g.priceGroup?._count.options;

/** Every price group, store ones by name then BROWN APP, with their store group and one product's rows */
export function listPriceGroups(db: Tx | PrismaService, productId: string) {
  return db.priceGroup.findMany({
    orderBy: [{ kind: 'asc' }, { name: 'asc' }],
    select: {
      id: true, code: true, name: true, kind: true,
      storeGroup: { select: { id: true, name: true, _count: { select: { stores: true } } } },
      prices: { where: { productId }, select: { price: true } },
      options: { where: { productId }, select: { optionId: true, priceDelta: true, isDefault: true } },
    },
  });
}

/** How a price group is shown in the price lists: groupId is the price group's id */
export const priceGroupHead = (g: { id: string; code: string; name: string; kind: string; storeGroup: { id: string; name: string; _count: { stores: number } } | null }) => ({
  groupId: g.id, code: g.code, name: g.name, kind: g.kind,
  storeGroupId: g.storeGroup?.id ?? null, storeGroup: g.storeGroup?.name ?? null,
  stores: g.storeGroup?._count.stores ?? 0,
});

export interface JoinDifference {
  productId: string; sku: string; name: string;
  store: string; group: string;
}

@Injectable()
export class GroupPricingService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Copies the group prices to the given stores (all their products, or only some): price_override follows the
   * trigger, product_options are rewritten. Stores without a group go back to normal prices and options.
   */
  async sync(tx: Tx, storeIds: string[], productIds?: string[]) {
    if (!storeIds.length || (productIds && !productIds.length)) return;
    const stores = await tx.store.findMany({ where: { id: { in: storeIds } }, select: { id: true, groupId: true } });
    const grouped = stores.filter((s) => s.groupId).map((s) => s.id);
    const ungrouped = stores.filter((s) => !s.groupId).map((s) => s.id);
    const prod = productIds ? Prisma.sql`AND product_id = ANY(${productIds}::uuid[])` : Prisma.empty;
    // updated_at changes so the POS screens download the new prices
    if (grouped.length) await tx.$executeRaw`UPDATE inventory SET price_override = price_override, updated_at = now() WHERE store_id = ANY(${grouped}::uuid[]) ${prod}`;
    if (ungrouped.length) await tx.$executeRaw`UPDATE inventory SET price_override = NULL, updated_at = now() WHERE store_id = ANY(${ungrouped}::uuid[]) AND price_override IS NOT NULL ${prod}`;
    await tx.$executeRaw`DELETE FROM product_options WHERE store_id = ANY(${storeIds}::uuid[]) ${prod}`;
    if (grouped.length) {
      const gprod = productIds ? Prisma.sql`AND go.product_id = ANY(${productIds}::uuid[])` : Prisma.empty;
      await tx.$executeRaw`
        INSERT INTO product_options (id, product_id, option_id, store_id, price_delta, is_default, updated_at)
        SELECT gen_random_uuid(), go.product_id, go.option_id, s.id, go.price_delta, go.is_default, now()
        FROM group_options go JOIN store_groups sg ON sg.price_group_id = go.price_group_id JOIN stores s ON s.group_id = sg.id
        WHERE s.id = ANY(${grouped}::uuid[]) ${gprod}`;
      // products whose options changed but whose inventory row did not: bump the product so the POS reloads it
      if (productIds) await tx.product.updateMany({ where: { id: { in: productIds } }, data: { updatedAt: new Date() } });
    }
  }

  /** Copies prices to all the stores of some groups: store group ids or price group ids */
  async syncGroup(tx: Tx, groupIds: string[], productIds?: string[]) {
    const stores = await tx.store.findMany({ where: { OR: [{ groupId: { in: groupIds } }, { group: { priceGroupId: { in: groupIds } } }] }, select: { id: true } });
    await this.sync(tx, stores.map((s) => s.id), productIds);
  }

  /**
   * Sets a product's own price in price groups (null = the normal price; for BROWN APP: the store's walk-in price).
   * groupId: a price group, or a store group (its price group). Inside a transaction; copies to the stores.
   */
  async writePrices(tx: Tx, productId: string, sellPrice: number, groups: { groupId: string; price: number | null }[]) {
    const pgOf = await resolvePriceGroups(tx, groups.map((g) => g.groupId));
    for (const g of groups) {
      const priceGroupId = pgOf.get(g.groupId);
      if (!priceGroupId) throw new BadRequestException('Price group not found');
      if (g.price === null || Math.abs(g.price - sellPrice) < 0.005) await tx.groupPrice.deleteMany({ where: { priceGroupId, productId } });
      else await tx.groupPrice.upsert({ where: { priceGroupId_productId: { priceGroupId, productId } }, create: { priceGroupId, productId, price: g.price }, update: { price: g.price } });
    }
    await this.syncGroup(tx, [...pgOf.values()], [productId]);
  }

  /** The product's price in every price group (own price, or null = the normal price) */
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

  private async storeSets(tx: Tx | PrismaService, storeId: string) {
    const [inv, opts] = await Promise.all([
      tx.inventory.findMany({ where: { storeId }, select: { productId: true, priceOverride: true } }),
      tx.productOption.findMany({ where: { storeId }, select: { productId: true, optionId: true, priceDelta: true, isDefault: true } }),
    ]);
    return this.sets(inv.map((i) => ({ productId: i.productId, price: i.priceOverride })), opts);
  }

  /** A store group's prices (its price group's; none = no own prices) */
  private async groupSets(tx: Tx | PrismaService, groupId: string) {
    const g = await tx.storeGroup.findUnique({ where: { id: groupId }, select: { priceGroupId: true } });
    const priceGroupId = g?.priceGroupId ?? '00000000-0000-0000-0000-000000000000';
    const [prices, opts] = await Promise.all([
      tx.groupPrice.findMany({ where: { priceGroupId }, select: { productId: true, price: true } }),
      tx.groupOption.findMany({ where: { priceGroupId }, select: { productId: true, optionId: true, priceDelta: true, isDefault: true } }),
    ]);
    return this.sets(prices, opts);
  }

  private sets(prices: { productId: string; price: Prisma.Decimal | null }[], opts: { productId: string; optionId: string; priceDelta: Prisma.Decimal; isDefault: boolean }[]) {
    const m = new Map<string, PriceSet>();
    const get = (id: string) => m.get(id) ?? (m.set(id, { price: null, options: [] }), m.get(id)!);
    for (const p of prices) if (p.price !== null) get(p.productId).price = Number(p.price);
    for (const o of opts) get(o.productId).options.push({ optionId: o.optionId, priceDelta: Number(o.priceDelta), isDefault: o.isDefault });
    return m;
  }

  /**
   * Before a store joins a group: the products whose price in the store (its old store price or size prices)
   * differs from the group's. An empty group (no stores, no prices) takes the store's prices: no differences.
   */
  async joinDifferences(storeId: string, groupId: string): Promise<{ adoptAll: boolean; differences: JoinDifference[] }> {
    const store = await this.prisma.store.findUnique({ where: { id: storeId }, select: { groupId: true } });
    if (!store) throw new NotFoundException('Store not found');
    if (store.groupId === groupId) return { adoptAll: false, differences: [] };
    const group = await this.prisma.storeGroup.findUnique({ where: { id: groupId }, select: GROUP_COUNTS });
    if (!group) throw new NotFoundException('Store group not found');
    const [st, gr] = await Promise.all([this.storeSets(this.prisma, storeId), this.groupSets(this.prisma, groupId)]);
    const adoptAll = isEmptyGroup(group);
    if (adoptAll) return { adoptAll, differences: [] };
    const empty: PriceSet = { price: null, options: [] };
    const ids = [...new Set([...st.keys(), ...gr.keys()])].filter((id) => !same(st.get(id) ?? empty, gr.get(id) ?? empty));
    if (!ids.length) return { adoptAll, differences: [] };
    const [products, optNames] = await Promise.all([
      this.prisma.product.findMany({ where: { id: { in: ids }, isIngredient: false }, select: { id: true, sku: true, name: true, sellPrice: true }, orderBy: { name: 'asc' } }),
      this.prisma.modifierOption.findMany({ where: { id: { in: [...st.values(), ...gr.values()].flatMap((s) => s.options.map((o) => o.optionId)) } }, select: { id: true, name: true } }),
    ]);
    const nameOf = new Map(optNames.map((o) => [o.id, o.name]));
    const describe = (s: PriceSet | undefined, normal: number) => {
      const base = s?.price ?? normal;
      const head = s?.price === null || !s ? `$${base.toFixed(2)} (normal)` : `$${base.toFixed(2)}`;
      const sizes = (s?.options ?? []).filter((o) => o.priceDelta !== 0 || s!.options.length > 1).map((o) => `${nameOf.get(o.optionId) ?? '?'} $${(base + o.priceDelta).toFixed(2)}`);
      return sizes.length ? `${head} · ${sizes.join(', ')}` : head;
    };
    return {
      adoptAll,
      differences: products.map((p) => ({ productId: p.id, sku: p.sku, name: p.name, store: describe(st.get(p.id), Number(p.sellPrice)), group: describe(gr.get(p.id), Number(p.sellPrice)) })),
    };
  }

  /**
   * Puts a store in a group (or out of any group). keepStorePrices: products whose store price becomes the
   * group's price (chosen from the differences); an empty group takes all the store's prices.
   */
  async setStoreGroup(tx: Tx, storeId: string, groupId: string | null, keepStorePrices: string[] = []) {
    const store = await tx.store.findUnique({ where: { id: storeId }, select: { groupId: true } });
    if (!store) throw new NotFoundException('Store not found');
    if (store.groupId === groupId) return;
    if (groupId) {
      const group = await tx.storeGroup.findUnique({ where: { id: groupId }, select: GROUP_COUNTS });
      if (!group) throw new NotFoundException('Store group not found');
      const adoptAll = isEmptyGroup(group);
      const st = await this.storeSets(tx, storeId);
      const take = adoptAll ? [...st.keys()] : keepStorePrices;
      // the store's prices go into the group's price group (a group without one gets one)
      const priceGroupId = take.length ? (await resolvePriceGroups(tx, [groupId])).get(groupId)! : null;
      for (const productId of take) {
        const s = st.get(productId) ?? { price: null, options: [] };
        if (s.price === null) await tx.groupPrice.deleteMany({ where: { priceGroupId: priceGroupId!, productId } });
        else await tx.groupPrice.upsert({ where: { priceGroupId_productId: { priceGroupId: priceGroupId!, productId } }, create: { priceGroupId: priceGroupId!, productId, price: s.price }, update: { price: s.price } });
        await tx.groupOption.deleteMany({ where: { priceGroupId: priceGroupId!, productId } });
        if (s.options.length) await tx.groupOption.createMany({ data: s.options.map((o) => ({ priceGroupId: priceGroupId!, productId, ...o })) });
      }
      // the other stores of the group get the prices taken from this store
      if (take.length && !adoptAll) await this.syncGroup(tx, [groupId], take);
    }
    await tx.store.update({ where: { id: storeId }, data: { groupId } });
    await this.sync(tx, [storeId]);
    // the delivery partners and their "not sold" products follow the group: the POS reloads every product
    await tx.inventory.updateMany({ where: { storeId }, data: { updatedAt: new Date() } });
  }

  async assertGroup(groupId: string) {
    const g = await this.prisma.storeGroup.findUnique({ where: { id: groupId }, select: { id: true, code: true, name: true } });
    if (!g) throw new BadRequestException('Store group not found');
    return g;
  }
}
