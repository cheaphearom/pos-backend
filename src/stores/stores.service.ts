// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { assertStoreAccess, hasPermission, Principal } from '../common/principal';
import { PrismaService } from '../prisma/prisma.service';
import { CreateStoreWithProductsDto, UpdateStoreDto } from './stores.dto';
import { GroupPricingService } from '../store-groups/group-pricing.service';
import { setStorePartners } from '../partners/group-partners';

@Injectable()
export class StoresService {
  constructor(private readonly prisma: PrismaService, private readonly pricing: GroupPricingService) {}

  list(p: Principal, includeInactive = false) {
    return this.prisma.store.findMany({
      where: {
        ...(p.storeIds !== 'ALL' && { id: { in: p.storeIds } }),
        ...(!includeInactive && { isActive: true }),
      },
      orderBy: { code: 'asc' },
      omit: { receiptSeq: true },
      include: { partners: { select: { partnerId: true } } },
    }).then((rows) => rows.map(({ partners, ...s }) => ({ ...s, partnerIds: partners.map((x) => x.partnerId) })));
  }

  /** Names of all active stores (e.g. to choose a transfer destination). No details. */
  directory() {
    return this.prisma.store.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } });
  }

  async get(p: Principal, id: string) {
    assertStoreAccess(p, id);
    const { partners, ...store } = await this.prisma.store.findUniqueOrThrow({ where: { id }, omit: { receiptSeq: true }, include: { partners: { select: { partnerId: true } } } });
    const [staff, products] = await Promise.all([
      this.prisma.storeUser.count({ where: { storeId: id } }),
      this.prisma.inventory.count({ where: { storeId: id, isListed: true } }),
    ]);
    return { ...store, partnerIds: partners.map((x) => x.partnerId), staffCount: staff, productCount: products };
  }

  /**
   * A new store sells every active product, or the same products as another store, in the same store group
   * (so at the same prices) and on the same delivery partners.
   */
  async create({ copyProductsFrom, partnerIds, ...dto }: CreateStoreWithProductsDto) {
    return this.prisma.$transaction(async (tx) => {
      const from = copyProductsFrom ? await tx.store.findUnique({ where: { id: copyProductsFrom }, select: { groupId: true } }) : null;
      const store = await tx.store.create({ data: { ...dto, groupId: from?.groupId ?? null, kitchenStations: plainStations(dto.kitchenStations) }, omit: { receiptSeq: true } });
      const listing = copyProductsFrom
        ? await tx.inventory.findMany({ where: { storeId: copyProductsFrom, isListed: true }, select: { productId: true, reorderLevel: true } })
        : (await tx.product.findMany({ where: { isActive: true }, select: { id: true } })).map((p) => ({ productId: p.id, reorderLevel: undefined }));
      if (listing.length) await tx.inventory.createMany({ data: listing.map((l) => ({ ...l, storeId: store.id })) });
      // the price group's size and option prices, else ALL-P's (the price itself is set by the database trigger)
      await this.pricing.sync(tx, [store.id]);
      const partners = partnerIds
        ?? (copyProductsFrom
          ? (await tx.storePartner.findMany({ where: { storeId: copyProductsFrom }, select: { partnerId: true } })).map((x) => x.partnerId)
          : (await tx.deliveryPartner.findMany({ where: { isActive: true }, select: { id: true } })).map((x) => x.id));
      if (partners.length) await this.assertPartners(tx, partners).then(() => setStorePartners(tx, store.id, partners));
      return store;
    });
  }

  async update(p: Principal, id: string, { partnerIds, ...dto }: UpdateStoreDto) {
    assertStoreAccess(p, id);
    // which partners a store sells on is decided by head office
    if (partnerIds && !hasPermission(p, 'stores')) throw new ForbiddenException('Only admins allowed "stores" choose the delivery partners a store sells on');
    return this.prisma.$transaction(async (tx) => {
      const store = await tx.store.update({ where: { id }, data: { ...dto, kitchenStations: plainStations(dto.kitchenStations) }, omit: { receiptSeq: true } });
      if (partnerIds) {
        await this.assertPartners(tx, partnerIds);
        await setStorePartners(tx, id, partnerIds);
      }
      return store;
    });
  }

  private async assertPartners(tx: Prisma.TransactionClient, ids: string[]) {
    const n = await tx.deliveryPartner.count({ where: { id: { in: ids } } });
    if (n !== new Set(ids).size) throw new BadRequestException('Delivery partner not found');
  }
}

/** Kitchen stations as plain JSON (names trimmed, station ids unique). */
function plainStations(list?: { id: string; name: string; categoryIds: string[] }[]) {
  if (list === undefined) return undefined;
  const ids = new Set<string>();
  for (const st of list) {
    if (ids.has(st.id)) throw new BadRequestException('Two kitchen stations have the same id');
    ids.add(st.id);
  }
  return list.map((st) => ({ id: st.id, name: st.name.trim(), categoryIds: [...st.categoryIds] }));
}
