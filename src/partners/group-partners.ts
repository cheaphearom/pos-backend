// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Which delivery partners a store sells on, and the products a partner does not sell in a store group.
 *  - Each store picks its partners (Stores page). None: the store takes no partner orders.
 *  - A product is sold on every partner unless it has a "not sold" row for that partner in the store's group.
 */
import { Prisma } from '@prisma/client';

type Db = Pick<Prisma.TransactionClient, 'storePartner' | 'partnerUnlisted'>;

/** The partners a store sells on */
export async function storePartnerIds(db: Pick<Db, 'storePartner'>, storeId: string): Promise<Set<string>> {
  const rows = await db.storePartner.findMany({ where: { storeId }, select: { partnerId: true } });
  return new Set(rows.map((r) => r.partnerId));
}

/** The products (of those given) the partner does not sell in the group */
export async function unlistedFor(db: Pick<Db, 'partnerUnlisted'>, partnerId: string, groupId: string | null | undefined, productIds: string[]): Promise<Set<string>> {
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

/**
 * Sets the partners a store sells on; returns the partners added and removed. Bumps the store's products so its
 * POS reloads the partner list.
 */
export async function setStorePartners(tx: Prisma.TransactionClient, storeId: string, partnerIds: string[]) {
  const before = new Set((await tx.storePartner.findMany({ where: { storeId }, select: { partnerId: true } })).map((r) => r.partnerId));
  const want = new Set(partnerIds);
  const added = [...want].filter((id) => !before.has(id));
  const removed = [...before].filter((id) => !want.has(id));
  if (removed.length) await tx.storePartner.deleteMany({ where: { storeId, partnerId: { in: removed } } });
  if (added.length) await tx.storePartner.createMany({ data: added.map((partnerId) => ({ storeId, partnerId })), skipDuplicates: true });
  if (added.length || removed.length) await tx.inventory.updateMany({ where: { storeId }, data: { updatedAt: new Date() } });
  return { added, removed };
}
