// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Which delivery partners a store group works with, and the products a partner does not sell in a group.
 *  - A store in a group takes orders only from the group's partners. A store without a group takes every partner's
 *    orders (it has no partner prices either: the walk-in price).
 *  - A product is sold on every partner unless it has a "not sold" row for that partner in the store's group.
 */
import { Prisma } from '@prisma/client';

type Db = Pick<Prisma.TransactionClient, 'storeGroupPartner' | 'partnerUnlisted'>;

/** The partners a store group works with; null = no group (every partner). */
export async function groupPartnerIds(db: Db, groupId: string | null | undefined): Promise<Set<string> | null> {
  if (!groupId) return null;
  const rows = await db.storeGroupPartner.findMany({ where: { groupId }, select: { partnerId: true } });
  return new Set(rows.map((r) => r.partnerId));
}

/** The products (of those given) the partner does not sell in the group */
export async function unlistedFor(db: Db, partnerId: string, groupId: string | null | undefined, productIds: string[]): Promise<Set<string>> {
  if (!groupId || !productIds.length) return new Set();
  const rows = await db.partnerUnlisted.findMany({ where: { partnerId, groupId, productId: { in: productIds } }, select: { productId: true } });
  return new Set(rows.map((r) => r.productId));
}

/**
 * Switches products on (sold = true) or off for a partner in some groups. Returns the products that changed and
 * bumps them so POS catalogues reload them.
 */
export async function setUnlisted(tx: Prisma.TransactionClient, partnerId: string, groupIds: string[], productIds: string[], sold: boolean): Promise<string[]> {
  if (!groupIds.length || !productIds.length) return [];
  const existing = await tx.partnerUnlisted.findMany({ where: { partnerId, groupId: { in: groupIds }, productId: { in: productIds } }, select: { groupId: true, productId: true } });
  const has = new Set(existing.map((r) => `${r.groupId}|${r.productId}`));
  let changed: string[];
  if (sold) {
    changed = existing.map((r) => r.productId);
    if (existing.length) await tx.partnerUnlisted.deleteMany({ where: { partnerId, groupId: { in: groupIds }, productId: { in: productIds } } });
  } else {
    const data = groupIds.flatMap((groupId) => productIds.filter((productId) => !has.has(`${groupId}|${productId}`)).map((productId) => ({ partnerId, groupId, productId })));
    changed = data.map((r) => r.productId);
    if (data.length) await tx.partnerUnlisted.createMany({ data, skipDuplicates: true });
  }
  const ids = [...new Set(changed)];
  if (ids.length) await tx.product.updateMany({ where: { id: { in: ids } }, data: { updatedAt: new Date() } });
  return ids;
}

/** Sets the partners of a store group; returns the partners added and removed. */
export async function setGroupPartners(tx: Prisma.TransactionClient, groupId: string, partnerIds: string[]) {
  const before = new Set((await tx.storeGroupPartner.findMany({ where: { groupId }, select: { partnerId: true } })).map((r) => r.partnerId));
  const want = new Set(partnerIds);
  const added = [...want].filter((id) => !before.has(id));
  const removed = [...before].filter((id) => !want.has(id));
  if (removed.length) await tx.storeGroupPartner.deleteMany({ where: { groupId, partnerId: { in: removed } } });
  if (added.length) await tx.storeGroupPartner.createMany({ data: added.map((partnerId) => ({ groupId, partnerId })), skipDuplicates: true });
  return { added, removed };
}
