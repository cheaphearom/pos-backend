// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Channel prices: delivery partner orders use DP-P, BROWN App orders use BROWN APP. Both are price groups that are
 * the same in every store (set on the Price groups page). A product without a price there uses the store's walk-in
 * price; their size / add-on rows replace the store's rows of the same option group.
 *
 * Price order at the POS and at checkout: DP-P (partner order) or BROWN APP (app order) → the store's price group →
 * ALL-P → normal price.
 */
import { Prisma } from '@prisma/client';
import type { ProductOptionRow } from '../modifiers/product-options';

type Db = Prisma.TransactionClient | { priceGroup: Prisma.TransactionClient['priceGroup']; groupPrice: Prisma.TransactionClient['groupPrice']; groupOption: Prisma.TransactionClient['groupOption'] };

export interface PartnerSet { price: Prisma.Decimal | null; options: ProductOptionRow[] }

/** The two price groups that are the same in every store */
export type ChannelKind = 'PARTNER' | 'APP';

/** The id of the DP-P (PARTNER) or BROWN APP (APP) price group */
export async function channelPriceGroupId(db: Pick<Db, 'priceGroup'>, kind: ChannelKind): Promise<string> {
  const g = await db.priceGroup.findFirst({ where: { kind }, select: { id: true } });
  if (!g) throw new Error(`The ${kind === 'APP' ? 'BROWN APP' : 'DP-P'} price group is missing: run the database migrations`);
  return g.id;
}

/** DP-P or BROWN APP prices, by product (only products with a price or size / add-on rows there) */
export async function channelPricesFor(db: Db, kind: ChannelKind, productIds: string[]): Promise<Map<string, PartnerSet>> {
  const out = new Map<string, PartnerSet>();
  if (!productIds.length) return out;
  const priceGroupId = await channelPriceGroupId(db, kind);
  const [prices, options] = await Promise.all([
    db.groupPrice.findMany({ where: { priceGroupId, productId: { in: productIds } }, select: { productId: true, price: true } }),
    db.groupOption.findMany({
      where: { priceGroupId, productId: { in: productIds }, option: { group: { type: { not: 'MODIFIER' } } } },
      select: { productId: true, optionId: true, priceDelta: true, isDefault: true, option: { select: { groupId: true } } },
    }),
  ]);
  const get = (id: string) => out.get(id) ?? (out.set(id, { price: null, options: [] }), out.get(id)!);
  for (const p of prices) get(p.productId).price = p.price;
  for (const o of options) get(o.productId).options.push({ optionId: o.optionId, groupId: o.option.groupId, price: o.priceDelta, isDefault: o.isDefault });
  return out;
}

/** The store's own option rows with the channel's rows in place of the option groups the channel prices. */
export function mergeOptions(own: ProductOptionRow[], partner: ProductOptionRow[] | undefined): ProductOptionRow[] {
  if (!partner?.length) return own;
  const replaced = new Set(partner.map((r) => r.groupId));
  return [...own.filter((r) => !replaced.has(r.groupId)), ...partner];
}
