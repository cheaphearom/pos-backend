// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { pageArgs, toPage } from '../common/pagination';
import { assertStoreAccess, Principal } from '../common/principal';
import { PrismaService } from '../prisma/prisma.service';
import { PriceHistoryService, PriceMeta } from '../prices/price-history.module';
import { writePartnerPrices } from '../partners/partner-pricing';
import { GroupPricingService, listPriceGroups, priceGroupHead, resolvePriceGroups } from '../store-groups/group-pricing.service';

const NONE = '00000000-0000-0000-0000-000000000000';
import { BulkPriceDto, CreateProductDto, ProductQueryDto, SetPointsDto, SetSizePricesDto, UpdateProductDto } from './products.dto';


export interface BulkPriceRow {
  productId: string; sku: string; name: string; sized: boolean; skipped?: string;
  normal: { before: number; after: number } | null;
  /** each store group that sells the product (own: the group has its own price, not the normal one) */
  groups: { groupId: string; name: string; own?: boolean; before?: number; after?: number; sizes?: { optionId: string; name: string; before: number | null; after: number | null }[] }[];
}

/** Rounds to the nearest step (0.05, 0.10, 0.25), or to cents. */
export function roundTo(v: number, step?: number | null) {
  const r = step ? Math.round(v / step) * step : v;
  return Math.round(r * 100) / 100;
}

/** The new price: + / - a percent, + / - an amount, or a fixed price; then rounded. */
export function changePrice(v: number, c: { type: 'PERCENT' | 'AMOUNT' | 'SET'; value: number }, step?: number | null) {
  const n = c.type === 'PERCENT' ? v * (1 + c.value / 100) : c.type === 'AMOUNT' ? v + c.value : c.value;
  return roundTo(n, step);
}

@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly history: PriceHistoryService,
    private readonly pricing: GroupPricingService,
  ) {}

  /** The product's size group (the drink option group of type SIZE), with the sizes it uses */
  async sizeGroup(productId: string) {
    const link = await this.prisma.productModifierGroup.findFirst({
      where: { productId, group: { type: 'SIZE' } },
      select: { group: { select: { id: true, name: true, options: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { id: true, name: true, priceDelta: true, isDefault: true } } } } },
    });
    if (!link) return null;
    const [used, gused, pused, tused] = await Promise.all([
      this.prisma.productOption.findMany({ where: { productId, option: { groupId: link.group.id } }, select: { optionId: true }, distinct: ['optionId'] }),
      this.prisma.groupOption.findMany({ where: { productId, option: { groupId: link.group.id } }, select: { optionId: true }, distinct: ['optionId'] }),
      this.prisma.partnerOption.findMany({ where: { productId, option: { groupId: link.group.id } }, select: { optionId: true }, distinct: ['optionId'] }),
      this.prisma.saleTypeOption.findMany({ where: { productId, option: { groupId: link.group.id } }, select: { optionId: true }, distinct: ['optionId'] }),
    ]);
    const usedIds = new Set([...used, ...gused, ...pused, ...tused].map((u) => u.optionId));
    // BROWN drinks use some sizes of the group (S, M, L): show only those; otherwise every size
    const options = usedIds.size ? link.group.options.filter((o) => usedIds.has(o.id)) : link.group.options;
    return { ...link.group, options };
  }

  /**
   * Full price of each size: the normal one, and in each price group (its price, or the normal price, plus the
   * size's extra). Null = the price group does not offer that size. groupId is the price group's id.
   */
  async sizePrices(id: string) {
    const product = await this.prisma.product.findUniqueOrThrow({ where: { id }, select: { sellPrice: true } });
    const group = await this.sizeGroup(id);
    if (!group || !group.options.length) return { groupId: null, sizes: [], normal: {}, groups: [] };
    const groups = await listPriceGroups(this.prisma, id);
    const sizeIds = new Set(group.options.map((o) => o.id));
    const round = (n: number) => Math.round(n * 100) / 100;
    const sell = Number(product.sellPrice);
    return {
      groupId: group.id,
      sizes: group.options.map((o) => ({ id: o.id, name: o.name })),
      normal: Object.fromEntries(group.options.map((o) => [o.id, round(sell + Number(o.priceDelta))])) as Record<string, number | null>,
      groups: groups.map((g) => {
        const own = g.options.filter((r) => sizeIds.has(r.optionId));
        const p = g.prices[0];
        const base = p ? Number(p.price) : sell;
        return {
          ...priceGroupHead(g),
          prices: Object.fromEntries(group.options.map((o) => {
            const r = own.find((x) => x.optionId === o.id);
            return [o.id, own.length ? (r ? round(base + Number(r.priceDelta)) : null) : round(base + Number(o.priceDelta))];
          })) as Record<string, number | null>,
        };
      }),
    };
  }

  /**
   * Save full size prices per store group. The group's price becomes its lowest size price (the price on the POS
   * tile), and each size keeps the difference, so sales and the POS work as before.
   */
  async setSizePrices(id: string, dto: SetSizePricesDto) {
    const product = await this.prisma.product.findUniqueOrThrow({ where: { id }, select: { sellPrice: true, name: true } });
    const group = await this.sizeGroup(id);
    if (!group) throw new BadRequestException(`${product.name} has no Size option group`);
    const sizeIds = new Set(group.options.map((o) => o.id));
    // groupId: a price group, or a store group (its price group)
    const ids = [...new Set(dto.groups.map((g) => g.groupId))];
    const [pgs, sgs] = await Promise.all([this.prisma.priceGroup.count({ where: { id: { in: ids } } }), this.prisma.storeGroup.count({ where: { id: { in: ids } } })]);
    if (pgs + sgs !== ids.length) throw new BadRequestException('Price group not found');
    for (const s of dto.groups) {
      if (s.prices.some((p) => !sizeIds.has(p.optionId))) throw new BadRequestException('Unknown size for this product');
      if (!s.prices.some((p) => p.price !== null)) throw new BadRequestException('Give at least one size price for each group');
    }
    await this.prisma.$transaction((tx) => this.writeSizePrices(tx, id, Number(product.sellPrice), group, dto.groups));
    return this.sizePrices(id);
  }

  /**
   * Saves full size prices for some price groups (smallest = the group's price, others as differences). groupId: a
   * price group, or a store group (its price group). Inside a transaction.
   */
  async writeSizePrices(tx: Prisma.TransactionClient, id: string, sellPrice: number, group: { id: string; options: { id: string; isDefault: boolean }[] }, groups: { groupId: string; prices: { optionId: string; price: number | null }[] }[]) {
    const pgOf = await resolvePriceGroups(tx, groups.map((g) => g.groupId));
    if (groups.some((g) => !pgOf.has(g.groupId))) throw new BadRequestException('Price group not found');
    groups = groups.map((g) => ({ ...g, groupId: pgOf.get(g.groupId)! }));
    for (const g of groups) {
      const priceGroupId = g.groupId;
      const priced = g.prices.filter((p): p is { optionId: string; price: number } => p.price !== null);
      const base = Math.min(...priced.map((p) => p.price));
      if (Math.abs(base - sellPrice) < 0.005) await tx.groupPrice.deleteMany({ where: { priceGroupId, productId: id } });
      else await tx.groupPrice.upsert({ where: { priceGroupId_productId: { priceGroupId, productId: id } }, create: { priceGroupId, productId: id, price: base }, update: { price: base } });
      const before = await tx.groupOption.findMany({ where: { productId: id, priceGroupId, option: { groupId: group.id } }, select: { optionId: true, isDefault: true } });
      const wasDefault = before.find((b) => b.isDefault)?.optionId;
      const defaultId = priced.some((p) => p.optionId === wasDefault) ? wasDefault : (group.options.find((o) => o.isDefault && priced.some((p) => p.optionId === o.id))?.id ?? priced[0].optionId);
      await tx.groupOption.deleteMany({ where: { productId: id, priceGroupId, option: { groupId: group.id } } });
      await tx.groupOption.createMany({
        data: priced.map((p) => ({ productId: id, priceGroupId, optionId: p.optionId, priceDelta: Math.round((p.price - base) * 100) / 100, isDefault: p.optionId === defaultId })),
      });
    }
    await this.pricing.syncGroup(tx, groups.map((g) => g.groupId), [id]);
  }

  /**
   * Bulk price change for ticked products. Preview (nothing saved) or apply (one transaction).
   * ALL: the normal price and every store group's own price and size prices. GROUP: that group's prices only.
   * Only groups with a store that sells the product are listed. Drinks with sizes: %, $ and rounding apply to each
   * size; "set" makes the smallest size that price and keeps the differences between sizes.
   */
  async bulkPrice(dto: BulkPriceDto, apply: boolean, meta: PriceMeta = { source: 'BULK' }) {
    if (dto.scope === 'STORE') {
      // scheduled before store groups: the store's group
      const st = dto.storeId ? await this.prisma.store.findUnique({ where: { id: dto.storeId }, select: { groupId: true, code: true } }) : null;
      if (!st?.groupId) throw new BadRequestException(`Store ${st?.code ?? ''} is not in a store group: prices are set per group`);
      dto = { ...dto, scope: 'GROUP', groupId: st.groupId };
    }
    if (dto.scope === 'PARTNER') return this.bulkPartnerPrice(dto, apply, meta);
    if (dto.scope === 'GROUP' && !dto.groupId) throw new BadRequestException('Choose the price group');
    // GROUP: a price group (older schedules: a store group, i.e. its price group)
    const onlyPg = dto.scope === 'GROUP' ? (await resolvePriceGroups(this.prisma, [dto.groupId!], false)).get(dto.groupId!) : undefined;
    if (dto.scope === 'GROUP' && !onlyPg) throw new BadRequestException('Price group not found');
    const groups = (await this.prisma.priceGroup.findMany({
      where: dto.scope === 'GROUP' ? { id: onlyPg } : {}, orderBy: [{ kind: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, kind: true, storeGroup: { select: { stores: { select: { id: true } } } } },
    })).map((g) => ({ id: g.id, name: g.name, app: g.kind === 'APP', stores: g.storeGroup?.stores ?? [] }));
    const products = await this.prisma.product.findMany({
      where: { id: { in: dto.productIds } },
      select: { id: true, sku: true, name: true, sellPrice: true, isIngredient: true, inventory: { where: { isListed: true }, select: { storeId: true } }, groupPrices: { select: { priceGroupId: true, price: true } } },
      orderBy: { name: 'asc' },
    });
    const f = (v: number) => changePrice(v, dto.change, dto.round);
    const rows: BulkPriceRow[] = [];
    for (const prod of products) {
      const base: BulkPriceRow = { productId: prod.id, sku: prod.sku, name: prod.name, sized: false, normal: null, groups: [] };
      if (prod.isIngredient) { rows.push({ ...base, skipped: 'Ingredient: no selling price' }); continue; }
      const selling = new Set(prod.inventory.map((i) => i.storeId));
      // BROWN APP: every store that sells it
      const gs = groups.filter((g) => (g.app ? selling.size > 0 : g.stores.some((s) => selling.has(s.id))));
      if (dto.scope === 'GROUP' && !gs.length) { rows.push({ ...base, skipped: 'Not sold in this price group\'s stores' }); continue; }
      if (dto.scope === 'ALL' && !selling.size) { rows.push({ ...base, skipped: 'Not sold in any store' }); continue; }
      const oldNormal = Number(prod.sellPrice);
      const newNormal = dto.scope === 'ALL' ? f(oldNormal) : oldNormal;
      const group = await this.sizeGroup(prod.id);
      const sp = group?.options.length ? await this.sizePrices(prod.id) : null;
      const row: BulkPriceRow = { ...base, sized: !!sp, normal: dto.scope === 'ALL' ? { before: oldNormal, after: newNormal } : null };
      for (const g of gs) {
        if (sp) {
          const cur = sp.groups.find((x) => x.groupId === g.id)?.prices ?? {};
          const priced = Object.values(cur).filter((v): v is number => v !== null);
          if (!priced.length) continue;
          const shift = dto.change.type === 'SET' ? dto.change.value - Math.min(...priced) : 0;
          row.groups.push({
            groupId: g.id, name: g.name,
            sizes: sp.sizes.map((z) => {
              const before = cur[z.id] ?? null;
              const after = before === null ? null : dto.change.type === 'SET' ? roundTo(before + shift, dto.round) : f(before);
              return { optionId: z.id, name: z.name, before, after };
            }),
          });
        } else {
          const ownRow = prod.groupPrices.find((x) => x.priceGroupId === g.id);
          const own = ownRow ? Number(ownRow.price) : null;
          const before = own ?? oldNormal;
          const after = dto.scope === 'ALL' ? (own === null ? newNormal : f(own)) : f(before);
          row.groups.push({ groupId: g.id, name: g.name, before, after, own: own !== null });
        }
      }
      rows.push(row);
    }
    const bad = rows.find((r) => r.normal && r.normal.after < 0 || r.groups.some((s) => (s.after ?? 0) < 0 || s.sizes?.some((z) => (z.after ?? 0) < 0)));
    if (bad) throw new BadRequestException(`${bad.name} would get a price below $0`);
    if (apply) {
      const changedIds = rows.filter((r) => !r.skipped).map((r) => r.productId);
      const before = await this.history.snapshot(changedIds);
      await this.prisma.$transaction(async (tx) => {
        for (const r of rows) {
          if (r.skipped) continue;
          const normal = r.normal?.after ?? Number(products.find((x) => x.id === r.productId)!.sellPrice);
          if (r.normal && r.normal.after !== r.normal.before) {
            await tx.product.update({ where: { id: r.productId }, data: { sellPrice: r.normal.after } });
            // stores without a group sell at the normal price
            await tx.inventory.updateMany({ where: { productId: r.productId, store: { groupId: null } }, data: { updatedAt: new Date() } });
          }
          if (r.sized) {
            const group = (await this.sizeGroup(r.productId))!;
            await this.writeSizePrices(tx, r.productId, normal, group, r.groups.map((s) => ({ groupId: s.groupId, prices: s.sizes!.map((z) => ({ optionId: z.optionId, price: z.after })) })));
          } else {
            // groups following the normal price keep following it (own: false)
            await this.pricing.writePrices(tx, r.productId, normal, r.groups.filter((s) => dto.scope === 'GROUP' || s.own).map((s) => ({ groupId: s.groupId, price: s.after! })));
            if (r.normal) await this.pricing.syncGroup(tx, r.groups.map((s) => s.groupId), [r.productId]);
          }
        }
      }, { timeout: 120_000 });
      await this.history.record(before, await this.history.snapshot(changedIds), meta);
    }
    return { applied: apply, changed: rows.filter((r) => !r.skipped).length, skipped: rows.filter((r) => r.skipped).length, rows };
  }

  async list(p: Principal, q: ProductQueryDto) {
    if (q.storeId) assertStoreAccess(p, q.storeId);
    // a group (e.g. Beverages) also lists the products of its categories
    const kids = q.categoryId ? await this.prisma.category.findMany({ where: { parentId: q.categoryId }, select: { id: true } }) : [];
    const where: Prisma.ProductWhereInput = {
      ...(q.categoryId && { categoryId: { in: [q.categoryId, ...kids.map((k) => k.id)] } }),
      ...(!q.includeInactive && { isActive: true }),
      ...(q.kind && { isIngredient: q.kind === 'ingredient' }),
      ...(q.storeId && q.listing === 'listed' && { inventory: { some: { storeId: q.storeId, isListed: true } } }),
      ...(q.storeId && q.listing === 'unlisted' && { NOT: { inventory: { some: { storeId: q.storeId, isListed: true } } } }),
      ...(q.notOnPartnerId && { partnerUnlisted: { some: { partnerId: q.notOnPartnerId } } }),
      ...(q.search && {
        OR: [
          { name: { contains: q.search, mode: 'insensitive' } },
          { sku: { contains: q.search, mode: 'insensitive' } },
          { barcode: q.search },
        ],
      }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        orderBy: { name: 'asc' },
        include: {
          category: { select: { id: true, name: true } },
          modifierGroups: { orderBy: { sortOrder: 'asc' }, select: { groupId: true } },
          // where a delivery partner does not sell it
          partnerUnlisted: { select: { partnerId: true, groupId: true } },
          ...(q.storeId && { inventory: { where: { storeId: q.storeId } } }),
        },
        ...pageArgs(q),
      }),
      this.prisma.product.count({ where }),
    ]);
    return toPage(rows.map((r) => withStorePrice(r, q.storeId)), total, q);
  }

  /** Replace the product's loyalty points (rows with 0 earn and 0 redeem are dropped). */
  async setPoints(id: string, dto: SetPointsDto) {
    const rows = new Map<string, { earn: number; redeem: number }>();
    for (const x of dto.points) {
      const size = x.size.trim();
      if (rows.has(size)) throw new BadRequestException(size ? `Size ${size} is listed twice` : 'The "every size" row is listed twice');
      if (x.earn || x.redeem) rows.set(size, { earn: x.earn, redeem: x.redeem });
    }
    await this.prisma.product.findUniqueOrThrow({ where: { id }, select: { id: true } });
    await this.prisma.$transaction([
      this.prisma.productPoints.deleteMany({ where: { productId: id } }),
      this.prisma.productPoints.createMany({ data: [...rows].map(([size, v]) => ({ productId: id, size, ...v })) }),
      // tills download the product again
      this.prisma.product.update({ where: { id }, data: { updatedAt: new Date() } }),
    ]);
    return this.prisma.productPoints.findMany({ where: { productId: id }, select: { size: true, earn: true, redeem: true }, orderBy: { size: 'asc' } });
  }

  async get(p: Principal, id: string, storeId?: string) {
    if (storeId) assertStoreAccess(p, storeId);
    const product = await this.prisma.product.findUniqueOrThrow({
      where: { id },
      include: {
        category: { select: { id: true, name: true } },
        points: { select: { size: true, earn: true, redeem: true }, orderBy: { size: 'asc' } },
        inventory: {
          where: p.storeIds === 'ALL' ? {} : { storeId: { in: p.storeIds } },
          include: { store: { select: { id: true, code: true, name: true } } },
        },
      },
    });
    return withStorePrice(product, storeId);
  }

  /**
   * Bulk change of one delivery partner's prices in one store group. A product without a partner price starts from
   * its walk-in price there (group price or normal price; for sizes, the group's size prices).
   */
  private async bulkPartnerPrice(dto: BulkPriceDto, apply: boolean, meta: PriceMeta) {
    if (!dto.partnerId || !dto.groupId) throw new BadRequestException('Choose the delivery partner and the store group');
    const [partner, group] = await Promise.all([
      this.prisma.deliveryPartner.findUnique({ where: { id: dto.partnerId }, select: { id: true, code: true } }),
      this.prisma.storeGroup.findUnique({ where: { id: dto.groupId }, select: { id: true, code: true, name: true, priceGroupId: true, stores: { select: { id: true } } } }),
    ]);
    if (!partner) throw new BadRequestException('Delivery partner not found');
    if (!group) throw new BadRequestException('Store group not found');
    if (!(await this.prisma.storeGroupPartner.count({ where: { groupId: group.id, partnerId: partner.id } }))) throw new BadRequestException(`${group.name} does not work with ${partner.code}`);
    const products = await this.prisma.product.findMany({
      where: { id: { in: dto.productIds } },
      select: {
        id: true, sku: true, name: true, sellPrice: true, isIngredient: true, inventory: { where: { isListed: true }, select: { storeId: true } },
        groupPrices: { where: { priceGroupId: group.priceGroupId ?? NONE }, select: { price: true } },
        partnerPrices: { where: { groupId: group.id, partnerId: partner.id }, select: { price: true } },
        partnerOptions: { where: { groupId: group.id, partnerId: partner.id }, select: { optionId: true, priceDelta: true } },
      },
      orderBy: { name: 'asc' },
    });
    const f = (v: number) => changePrice(v, dto.change, dto.round);
    const name = `${partner.code} · ${group.name}`;
    const rows: BulkPriceRow[] = [];
    const sizeGroups = new Map<string, Awaited<ReturnType<ProductsService['sizeGroup']>>>();
    for (const prod of products) {
      const base: BulkPriceRow = { productId: prod.id, sku: prod.sku, name: prod.name, sized: false, normal: null, groups: [] };
      if (prod.isIngredient) { rows.push({ ...base, skipped: 'Ingredient: no selling price' }); continue; }
      if (!group.stores.some((s) => prod.inventory.some((i) => i.storeId === s.id))) { rows.push({ ...base, skipped: 'Not sold in this group\'s stores' }); continue; }
      const size = await this.sizeGroup(prod.id);
      sizeGroups.set(prod.id, size);
      const own = prod.partnerPrices[0] ? Number(prod.partnerPrices[0].price) : null;
      const walkIn = prod.groupPrices[0] ? Number(prod.groupPrices[0].price) : Number(prod.sellPrice);
      if (size?.options.length) {
        // the partner's sizes, or the group's walk-in sizes
        let cur: Record<string, number | null>;
        const sizeRows = prod.partnerOptions.filter((o) => size.options.some((z) => z.id === o.optionId));
        if (own !== null && sizeRows.length) cur = Object.fromEntries(size.options.map((z) => { const r = sizeRows.find((x) => x.optionId === z.id); return [z.id, r ? roundTo(own + Number(r.priceDelta)) : null]; }));
        else {
          // walk-in sizes; a partner price without its own sizes moves them all (as the POS prices them)
          const sp = await this.sizePrices(prod.id);
          // a store group without a price group: the normal sizes
          const walk: Record<string, number | null> = (group.priceGroupId ? sp.groups.find((x) => x.groupId === group.priceGroupId)?.prices : sp.normal) ?? {};
          cur = Object.fromEntries(Object.entries(walk).map(([k, v]) => [k, v === null ? null : roundTo(v + (own ?? walkIn) - walkIn)]));
        }
        const priced = Object.values(cur).filter((v): v is number => v !== null);
        if (!priced.length) { rows.push({ ...base, skipped: 'No sizes in this group' }); continue; }
        const shift = dto.change.type === 'SET' ? dto.change.value - Math.min(...priced) : 0;
        rows.push({ ...base, sized: true, groups: [{ groupId: group.id, name, own: own !== null, sizes: size.options.map((z) => {
          const before = cur[z.id] ?? null;
          return { optionId: z.id, name: z.name, before, after: before === null ? null : dto.change.type === 'SET' ? roundTo(before + shift, dto.round) : f(before) };
        }) }] });
      } else {
        const before = own ?? walkIn;
        rows.push({ ...base, groups: [{ groupId: group.id, name, own: own !== null, before, after: f(before) }] });
      }
    }
    const bad = rows.find((r) => r.groups.some((s) => (s.after ?? 0) < 0 || s.sizes?.some((z) => (z.after ?? 0) < 0)));
    if (bad) throw new BadRequestException(`${bad.name} would get a price below $0`);
    if (apply) {
      await this.prisma.$transaction(async (tx) => {
        for (const r of rows) {
          if (r.skipped) continue;
          const g = r.groups[0];
          await writePartnerPrices(tx, r.productId, r.sized ? sizeGroups.get(r.productId) ?? null : null, [{
            partnerId: partner.id, groupId: group.id,
            ...(r.sized ? { sizes: g.sizes!.map((z) => ({ optionId: z.optionId, price: z.after })) } : { price: g.after! }),
          }]);
        }
      }, { timeout: 120_000 });
      void meta; // partner prices are not part of the store price history (the audit log records the change)
    }
    return { applied: apply, changed: rows.filter((r) => !r.skipped).length, skipped: rows.filter((r) => r.skipped).length, rows };
  }

  /**
   * Compact list of every active product this store sells, with its price and stock, for the POS
   * to keep offline. With `since`, only products whose data changed after that time
   * (including deactivated or no longer sold ones, so the POS can remove them).
   */
  async catalog(p: Principal, storeId: string, since?: string) {
    assertStoreAccess(p, storeId);
    const sinceDate = since ? new Date(since) : undefined;
    if (sinceDate && isNaN(sinceDate.getTime())) throw new NotFoundException('Invalid since date');
    const serverTime = new Date().toISOString();
    const store = await this.prisma.store.findUnique({ where: { id: storeId }, select: { groupId: true } });
    const groupId = store?.groupId ?? null;
    const rows = await this.prisma.product.findMany({
      where: sinceDate
        ? { OR: [{ updatedAt: { gt: sinceDate } }, { inventory: { some: { storeId, updatedAt: { gt: sinceDate } } } }] }
        : { isActive: true, isIngredient: false, inventory: { some: { storeId, isListed: true } } },
      select: {
        id: true, sku: true, barcode: true, name: true, nameKm: true, unit: true, sellPrice: true, taxable: true,
        trackStock: true, isActive: true, categoryId: true, imageUrl: true, isIngredient: true,
        inventory: { where: { storeId }, select: { quantity: true, priceOverride: true, isListed: true, partnerSoldOut: true } },
        modifierGroups: { orderBy: { sortOrder: 'asc' }, select: { groupId: true } },
        // loyalty points per size (earn when bought, redeem = pay for it with points)
        points: { select: { size: true, earn: true, redeem: true } },
        productOptions: { where: { storeId }, select: { optionId: true, priceDelta: true, isDefault: true, option: { select: { groupId: true } } } },
        // delivery partner prices in this store's group
        partnerPrices: { where: { groupId: groupId ?? '00000000-0000-0000-0000-000000000000' }, select: { partnerId: true, price: true } },
        partnerOptions: { where: { groupId: groupId ?? '00000000-0000-0000-0000-000000000000' }, select: { partnerId: true, optionId: true, priceDelta: true, isDefault: true, option: { select: { groupId: true } } } },
        // partners that do not sell the product in this store's group
        partnerUnlisted: { where: { groupId: groupId ?? '00000000-0000-0000-0000-000000000000' }, select: { partnerId: true } },
        // dine-in / take-away / app prices in this store's group
        saleTypePrices: { where: { groupId: groupId ?? '00000000-0000-0000-0000-000000000000' }, select: { saleType: true, price: true } },
        saleTypeOptions: { where: { groupId: groupId ?? '00000000-0000-0000-0000-000000000000', option: { group: { type: { not: 'MODIFIER' } } } }, select: { saleType: true, optionId: true, priceDelta: true, isDefault: true, option: { select: { groupId: true } } } },
      },
      orderBy: { name: 'asc' },
    });
    // every partner, on every sync (a short list): the POS offers the active ones its store group works with
    // (available; a store without a group: every partner)
    const partners = await this.prisma.deliveryPartner.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, code: true, name: true, isActive: true, groups: { where: { groupId: groupId ?? '00000000-0000-0000-0000-000000000000' }, select: { groupId: true } } },
    });
    return {
      serverTime,
      full: !sinceDate,
      partners: partners.map(({ groups, ...x }) => ({ ...x, available: !groupId || groups.length > 0 })),
      products: rows.map(({ inventory, sellPrice, modifierGroups, isIngredient, productOptions, partnerPrices, partnerOptions, partnerUnlisted, saleTypePrices, saleTypeOptions, ...r }) => ({
        ...r,
        // partners that do not sell it in this store's group (hidden on their orders)
        partnerUnlisted: partnerUnlisted.map((x) => x.partnerId),
        // partner orders: the partner's price (null = the walk-in price) and its own size / option rows
        partnerPrices: [...new Set([...partnerPrices, ...partnerOptions].map((x) => x.partnerId))].map((partnerId) => ({
          partnerId,
          price: partnerPrices.find((x) => x.partnerId === partnerId)?.price ?? null,
          optionPrices: partnerOptions.filter((o) => o.partnerId === partnerId).map((o) => ({ optionId: o.optionId, groupId: o.option.groupId, price: o.priceDelta, isDefault: o.isDefault })),
        })),
        // dine-in / take-away / app orders: the sale type's price (null = the walk-in price) and its size / add-on rows
        saleTypePrices: [...new Set([...saleTypePrices, ...saleTypeOptions].map((x) => x.saleType))].map((saleType) => ({
          saleType,
          price: saleTypePrices.find((x) => x.saleType === saleType)?.price ?? null,
          optionPrices: saleTypeOptions.filter((o) => o.saleType === saleType).map((o) => ({ optionId: o.optionId, groupId: o.option.groupId, price: o.priceDelta, isDefault: o.isDefault })),
        })),
        // this store's own options (sizes with their price, which options the drink offers)
        optionPrices: productOptions.map((o) => ({ optionId: o.optionId, groupId: o.option.groupId, price: o.priceDelta, isDefault: o.isDefault })),
        // ingredients are never sold at the POS, nor products this store does not sell
        isActive: r.isActive && !isIngredient && !!inventory[0]?.isListed,
        // kept for walk-in customers: not on delivery partner orders in this store
        partnerSoldOut: !!inventory[0]?.partnerSoldOut,
        modifierGroupIds: modifierGroups.map((m) => m.groupId),
        price: inventory[0]?.priceOverride ?? sellPrice,
        stock: inventory[0]?.quantity ?? '0',
      })),
    };
  }

  /** Fast lookup for the POS screen: barcode scan or exact SKU. */
  async lookup(p: Principal, code: string, storeId: string) {
    assertStoreAccess(p, storeId);
    const product = await this.prisma.product.findFirst({
      where: { isActive: true, OR: [{ barcode: code }, { sku: code }] },
      include: { inventory: { where: { storeId } } },
    });
    if (!product) throw new NotFoundException(`No product with barcode or SKU "${code}"`);
    if (!product.inventory[0]?.isListed) throw new NotFoundException(`${product.name} is not sold in this store`);
    return withStorePrice(product, storeId);
  }

  /** A new product is sold in the chosen stores, or in every store when none are given (prices: see store groups). */
  async create({ modifierGroupIds, stores, ...dto }: CreateProductDto) {
    const listing = stores ?? (await this.allStores()).map((storeId) => ({ storeId, price: null }));
    const known = new Set(await this.allStores());
    const unknown = listing.find((s) => !known.has(s.storeId));
    if (unknown) throw new BadRequestException(`Store ${unknown.storeId} not found`);
    return this.prisma.product.create({
      data: {
        ...dto,
        ...(modifierGroupIds && { modifierGroups: { create: modifierGroupIds.map((groupId, i) => ({ groupId, sortOrder: i })) } }),
        inventory: { create: listing.map((s) => ({ storeId: s.storeId, isListed: true })) },
      },
    });
  }

  private async allStores() {
    return (await this.prisma.store.findMany({ select: { id: true } })).map((s) => s.id);
  }

  update(id: string, { modifierGroupIds, ...dto }: UpdateProductDto) {
    return this.prisma.$transaction(async (tx) => {
      if (modifierGroupIds) {
        await tx.productModifierGroup.deleteMany({ where: { productId: id } });
        await tx.productModifierGroup.createMany({ data: modifierGroupIds.map((groupId, i) => ({ productId: id, groupId, sortOrder: i })) });
      }
      // updatedAt changes so offline POS catalogues pick up the new options.
      return tx.product.update({ where: { id }, data: { ...dto, updatedAt: new Date() } });
    });
  }

  /** Create or update many products by SKU in one transaction (for imports and integrations). */
  async bulkUpsert(products: CreateProductDto[]) {
    const storeIds = await this.allStores();
    const results = await this.prisma.$transaction(
      products.map(({ modifierGroupIds: _ignored, stores, ...dto }) =>
        this.prisma.product.upsert({
          where: { sku: dto.sku },
          // New products: sold in the given stores, or in every store
          create: { ...dto, inventory: { create: (stores ?? storeIds.map((storeId) => ({ storeId, price: null }))).filter((s) => storeIds.includes(s.storeId)).map((s) => ({ storeId: s.storeId })) } },
          update: dto,
          select: { id: true, sku: true },
        }),
      ),
    );
    return { count: results.length, products: results };
  }
}

/** Adds `price` (the store group's price or the normal one) and `stock` when a store is given. */
function withStorePrice<T extends { sellPrice: Prisma.Decimal; inventory?: { storeId: string; quantity: Prisma.Decimal; priceOverride: Prisma.Decimal | null; isListed: boolean }[] }>(
  product: T,
  storeId?: string,
) {
  if (!storeId) return product;
  const inv = product.inventory?.find((i) => i.storeId === storeId);
  const { inventory, ...rest } = product;
  return {
    ...rest,
    inventory,
    price: inv?.priceOverride ?? product.sellPrice,
    stock: inv?.quantity ?? new Prisma.Decimal(0),
    /** this store sells the product */
    listed: !!inv?.isListed,
  };
}
