// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Delivery partner prices (Grab, foodpanda...). A product can have its own price for a partner in a store group;
 * without one, the partner order uses the group's walk-in price. Partner size / option rows replace the walk-in rows
 * of the same option group.
 *
 * Price order at the POS and at checkout: partner × group price → store group price → normal price.
 */
import { Prisma } from '@prisma/client';
import type { ProductOptionRow } from '../modifiers/product-options';

type Db = Prisma.TransactionClient | { partnerPrice: Prisma.TransactionClient['partnerPrice']; partnerOption: Prisma.TransactionClient['partnerOption'] };

export interface PartnerSet { price: Prisma.Decimal | null; options: ProductOptionRow[] }

/** The partner's own prices in a store group, by product (only products with a partner price or option rows). */
export async function partnerPricesFor(db: Db, partnerId: string, groupId: string | null, productIds: string[]): Promise<Map<string, PartnerSet>> {
  const out = new Map<string, PartnerSet>();
  if (!groupId || !productIds.length) return out;
  const [prices, options] = await Promise.all([
    db.partnerPrice.findMany({ where: { partnerId, groupId, productId: { in: productIds } }, select: { productId: true, price: true } }),
    db.partnerOption.findMany({
      where: { partnerId, groupId, productId: { in: productIds } },
      select: { productId: true, optionId: true, priceDelta: true, isDefault: true, option: { select: { groupId: true } } },
    }),
  ]);
  const get = (id: string) => out.get(id) ?? (out.set(id, { price: null, options: [] }), out.get(id)!);
  for (const p of prices) get(p.productId).price = p.price;
  for (const o of options) get(o.productId).options.push({ optionId: o.optionId, groupId: o.option.groupId, price: o.priceDelta, isDefault: o.isDefault });
  return out;
}

/** The store's own option rows with the partner's rows in place of the option groups the partner prices. */
export function mergeOptions(own: ProductOptionRow[], partner: ProductOptionRow[] | undefined): ProductOptionRow[] {
  if (!partner?.length) return own;
  const replaced = new Set(partner.map((r) => r.groupId));
  return [...own.filter((r) => !replaced.has(r.groupId)), ...partner];
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Writes partner price rows inside a transaction. A sized product keeps its smallest size price as the partner price
 * and each size as a difference (like store group size prices). Bumps the product so POS catalogues reload it.
 */
export async function writePartnerPrices(
  tx: Prisma.TransactionClient, productId: string,
  size: { id: string; options: { id: string; isDefault: boolean }[] } | null,
  rows: { partnerId: string; groupId: string; price?: number | null; sizes?: { optionId: string; price: number | null }[] | null }[],
) {
  for (const r of rows) {
    const key = { partnerId: r.partnerId, groupId: r.groupId, productId };
    const priced = (r.sizes ?? []).filter((s): s is { optionId: string; price: number } => s.price !== null);
    if (size) await tx.partnerOption.deleteMany({ where: { ...key, option: { groupId: size.id } } });
    const base = priced.length ? Math.min(...priced.map((s) => s.price)) : r.price ?? null;
    if (base === null) {
      await tx.partnerPrice.deleteMany({ where: key });
      continue;
    }
    await tx.partnerPrice.upsert({ where: { partnerId_groupId_productId: key }, create: { ...key, price: base }, update: { price: base } });
    if (size && priced.length) {
      const defaultId = size.options.find((o) => o.isDefault && priced.some((s) => s.optionId === o.id))?.id ?? priced[0].optionId;
      await tx.partnerOption.createMany({ data: priced.map((s) => ({ ...key, optionId: s.optionId, priceDelta: r2(s.price - base), isDefault: s.optionId === defaultId })) });
    }
  }
  await tx.product.update({ where: { id: productId }, data: { updatedAt: new Date() } });
}
