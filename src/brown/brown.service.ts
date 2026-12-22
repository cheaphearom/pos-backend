// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { UnprocessableEntityException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { OptionGroupType, Prisma } from '@prisma/client';
import { createHmac, randomUUID } from 'node:crypto';
import { ApiLogService } from '../api-log/api-log';
import { RedisBus } from '../common/redis';
import { brownConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { PriceHistoryService } from '../prices/price-history.module';
import { GroupPricingService, resolvePriceGroups } from '../store-groups/group-pricing.service';
import { BrownSyncDto } from './brown.dto';

/** One menu item, as the POS needs it */
export interface BrownItem {
  sku: string;
  name: string;
  /** BROWN group (e.g. Beverages): the parent of the category. Null for Personal Menu and similar groups. */
  group: string | null;
  category: string;
  imageUrl: string | null;
  /** Icons for the POS category tabs: the group's image, the category's icon and its icon while selected */
  groupImage: string | null;
  categoryIcon: string | null;
  categoryActiveIcon: string | null;
  /** Loyalty points per size (size "" = the item has one size); null = BROWN sent no points for the item */
  points: { size: string; earn: number; redeem: number }[] | null;
  /** Lowest size price (the price shown on the POS tile); sizes add the difference */
  price: number;
  /** true when the response has the item's detail (sizes, options, add-ons): the full POS menu */
  hasDetail: boolean;
  /** S / M / L with their full price in this store, cheapest first */
  sizes: { name: string; price: number; isDefault: boolean; earn: number; redeem: number }[];
  /** Free choices, e.g. Sweetness: Less Sweet-50%, Extra Sweet-150% */
  modifiers: { group: string; options: { name: string; code: string | null }[] }[];
  /** Paid extras, e.g. Personalize: Extra Caramel Syrup +0.50 (code: BROWN addon_code) */
  addons: { group: string; options: { name: string; price: number; code: string | null }[] }[];
}

/** Name of the option group that holds the sizes */
export const SIZE_GROUP = 'Size';
/** BROWN size codes (detail.prices[].fcode) */
const SIZE_BY_FCODE: Record<number, string> = { 1: 'S', 2: 'M', 3: 'L' };

const money = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
};
/** Whole points (get_point / spend_point), 0 when missing */
const pts = (v: unknown) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 && n < 1_000_000 ? n : 0;
};
/** An image address BROWN sends: absolute, or a path on its web site; "…/null" and empty mean none */
export const brownImage = (v: unknown): string | null => {
  let u = typeof v === 'string' ? v.trim() : '';
  if (u.startsWith('/')) u = 'https://www.browncoffee.com.kh' + u;
  return /^https?:\/\/\S+$/.test(u) && !/\/(null)?$/i.test(u) && u.length <= 1000 ? u : null;
};
const clean = (v: unknown, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
/** "Sweetness 3" and "Sweetness" are the same choice for the cashier */
const groupName = (v: unknown) => clean(v, 60).replace(/\s+\d+$/, '');

/** Sizes, free options and paid add-ons from an item's `detail` (brown_pos_menu_listing, action list_item_menu_full). */
function parseDetail(d: any): Pick<BrownItem, 'sizes' | 'modifiers' | 'addons'> {
  // fcode is BROWN's size code: 1 = S, 2 = M, 3 = L (size_name is only used for an unknown code)
  const sizes = new Map<string, { name: string; price: number; isDefault: boolean; earn: number; redeem: number; order: number }>();
  for (const pr of Array.isArray(d?.prices) ? d.prices : []) {
    const fcode = Number(String(pr?.fcode ?? '').trim());
    const name = SIZE_BY_FCODE[fcode] ?? (clean(pr?.size_name, 60) || 'Regular');
    const price = money(pr?.price);
    if (price === null || sizes.has(name)) continue;
    sizes.set(name, { name, price, isDefault: String(pr?.default_size ?? '').trim() === '1', earn: pts(pr?.get_point), redeem: pts(pr?.spend_point), order: Number.isFinite(fcode) && fcode > 0 ? fcode : 99 });
  }
  const sizeList = [...sizes.values()]
    .sort((a, b) => a.order - b.order || a.price - b.price || a.name.localeCompare(b.name))
    .map(({ order: _, ...x }) => x);
  if (sizeList.length && !sizeList.some((x) => x.isDefault)) sizeList[0].isDefault = true;

  const code = (v: unknown) => clean(v, 40) || null;
  const modifiers = new Map<string, Map<string, string | null>>();
  for (const g of Array.isArray(d?.modifiers) ? d.modifiers : []) {
    const name = groupName(g?.modifier_group);
    if (!name) continue;
    const map = modifiers.get(name) ?? new Map<string, string | null>();
    for (const o of Array.isArray(g?.modifier_options) ? g.modifier_options : []) {
      const opt = clean(o?.modifier_item, 60);
      if (opt && !map.has(opt)) map.set(opt, code(o?.modifier_code));
    }
    if (map.size) modifiers.set(name, map);
  }
  const addons = new Map<string, Map<string, { price: number; code: string | null }>>();
  for (const g of Array.isArray(d?.addons) ? d.addons : []) {
    const name = groupName(g?.addon_group) || 'Add-ons';
    const map = addons.get(name) ?? new Map<string, { price: number; code: string | null }>();
    for (const o of Array.isArray(g?.addon_options) ? g.addon_options : []) {
      const opt = clean(o?.addon_item, 60);
      const price = money(o?.addon_price);
      if (opt && price !== null && !map.has(opt)) map.set(opt, { price, code: code(o?.addon_code) });
    }
    if (map.size) addons.set(name, map);
  }
  return {
    sizes: sizeList,
    modifiers: [...modifiers].map(([group, map]) => ({ group, options: [...map].map(([name, c]) => ({ name, code: c })) })),
    addons: [...addons].map(([group, map]) => ({ group, options: [...map].map(([name, o]) => ({ name, price: o.price, code: o.code })) })),
  };
}

/** An item's place in the POS category tree: group + category */
const catKey = (i: Pick<BrownItem, 'group' | 'category'>) => `${i.group ?? ''}\u0000${i.category}`;

/** These "categories" depend on the app user (favourites, recent orders), not on the menu. */
const PERSONAL = new Set(['my menu', 'recent', 'todays offer', "today's offer"]);
/** Groups whose items are also in a real category: an item found there only keeps it if it is nowhere else. */
const LAST_RESORT = new Set(['personal menu', 'all menu update']);

/**
 * data_encryption for the menu listing:
 *   Base64(YYYYMM) + Base64(HMAC-SHA512("BROWN_COFFEE" + access token + "CATEGORIZE_MENU_ITEM", dev_kid))
 * The month is the BROWN server's (Asia/Phnom_Penh).
 */
export function brownDataEnc(accessToken: string, devKid: string, now = new Date()): string {
  const ym = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Phnom_Penh', year: 'numeric', month: '2-digit' }).format(now).replace('-', '');
  const hash = createHmac('sha512', devKid).update('BROWN_COFFEE' + accessToken + 'CATEGORIZE_MENU_ITEM').digest('base64');
  return Buffer.from(ym).toString('base64') + hash;
}

/** Finds the `groups` list wherever the response puts it (result.groups, data.result.groups, ...). */
function findGroups(v: unknown, depth = 0): any[] | null {
  if (!v || typeof v !== 'object' || depth > 4) return null;
  if (Array.isArray((v as any).groups)) return (v as any).groups;
  for (const x of Object.values(v)) {
    const g = findGroups(x, depth + 1);
    if (g) return g;
  }
  return null;
}

/** What a BROWN answer contains, for error messages: "BROWN sent 2 groups: Beverages (Cold Drinks: 0 items, ...)" */
export function describeMenu(response: unknown): string {
  const groups = findGroups(response);
  const r = response as any;
  const head = [r?.code != null ? `code ${r.code}` : '', typeof r?.name === 'string' ? r.name : ''].filter(Boolean).join(', ');
  if (!groups) return `BROWN answered${head ? ` (${head})` : ''} without a menu.`;
  if (!groups.length) return `BROWN answered${head ? ` (${head})` : ''} with an empty menu (0 groups). Try BROWN group ids in the Sync dialog.`;
  const parts = groups.slice(0, 8).map((g: any) => {
    const cats = (Array.isArray(g?.categories) ? g.categories : []).map((c: any) => `${String(c?.category_name ?? '?').trim()}: ${Array.isArray(c?.items) ? c.items.length : 0}`);
    return `${String(g?.group_name ?? '?').trim()} (${cats.join(', ') || 'no categories'})`;
  });
  return `BROWN sent ${groups.length} group(s), items per category: ${parts.join('; ')}${groups.length > 8 ? '; …' : ''}. My Menu, Recent and Todays Offer are skipped; items need an item_id and a price.`;
}

/** The menu items of a BROWN response, one per SKU, each in its first real category. */
export function parseBrownMenu(response: unknown): BrownItem[] {
  const groups = findGroups(response);
  if (!groups) {
    const r = response as any;
    const msg = [r?.name, r?.description, r?.message].filter((x) => typeof x === 'string').join(' · ');
    throw new UnprocessableEntityException(`BROWN did not send a menu${msg ? `: ${msg}` : ''} (code ${r?.code ?? '?'})`);
  }
  const rows: (BrownItem & { rank: number })[] = [];
  groups.forEach((g, gi) => {
    const groupName = String(g?.group_name ?? '').trim().slice(0, 100);
    const lastResort = LAST_RESORT.has(groupName.toLowerCase());
    const groupImage = lastResort ? null : brownImage(g?.group_image);
    (Array.isArray(g?.categories) ? g.categories : []).forEach((c: any, ci: number) => {
      const category = String(c?.category_name ?? '').trim().slice(0, 100);
      if (!category || PERSONAL.has(category.toLowerCase())) return;
      const categoryIcon = brownImage(c?.category_icon);
      const categoryActiveIcon = brownImage(c?.category_active_icon);
      for (const it of Array.isArray(c?.items) ? c.items : []) {
        const hasDetail = !!it?.detail && typeof it.detail === 'object';
        const detail = hasDetail ? parseDetail(it.detail) : { sizes: [], modifiers: [], addons: [] };
        const sku = String(it?.item_id ?? it?.detail?.id_menu ?? '').trim();
        const price = Number(it?.price);
        // an item needs an id and a price: its own, or the sizes in its detail
        if (!sku || sku.length > 50 || (!detail.sizes.length && (!Number.isFinite(price) || price < 0))) continue;
        const pic = brownImage(it?.item_picture) ?? brownImage(it?.detail?.menu_picture);
        // points: per size from the detail; without a detail, the item's spend_point (redeem only)
        const points = detail.sizes.length
          ? detail.sizes.map((x) => ({ size: detail.sizes.length > 1 ? x.name : '', earn: x.earn, redeem: x.redeem }))
          : it?.spend_point !== undefined ? [{ size: '', earn: 0, redeem: pts(it.spend_point) }] : null;
        rows.push({
          sku,
          name: String(it?.item_name ?? it?.detail?.menu_name ?? sku).trim().slice(0, 200) || sku,
          group: lastResort ? null : groupName || null,
          category,
          imageUrl: pic,
          groupImage,
          categoryIcon,
          categoryActiveIcon,
          points: points && points.filter((x) => x.earn || x.redeem),
          price: detail.sizes.length ? Math.min(...detail.sizes.map((x) => x.price)) : Math.round(price * 100) / 100,
          hasDetail,
          ...detail,
          rank: (lastResort ? 1_000_000 : 0) + gi * 1000 + ci,
        });
      }
    });
  });
  const best = new Map<string, BrownItem & { rank: number }>();
  for (const r of rows) if (!best.has(r.sku) || r.rank < best.get(r.sku)!.rank) best.set(r.sku, r);
  return [...best.values()].map(({ rank: _, ...item }) => item);
}

export interface BrownSyncResult {
  store: string;
  brownStoreId: string | null;
  items: number;
  categoriesCreated: number;
  productsCreated: number;
  productsUpdated: number;
  addedToStore: number;
  storePrices: number;
  /** Items whose sizes, options or add-ons changed in this store */
  optionsUpdated: number;
  /** Items whose loyalty points changed */
  pointsUpdated: number;
}

/** One store in a "sync all stores" run */
export interface BrownSyncAllRow { store: string; name: string; ok: boolean; items?: number; productsCreated?: number; productsUpdated?: number; optionsUpdated?: number; error?: string }

/** A "sync all stores" run. It runs in the background; the Stores page asks for its progress. */
/** "Sync all stores" runs are kept in Redis this long, and one run holds the lock at most this long without progress */
const SYNC_JOB_KEEP_S = 86_400;
const SYNC_LOCK = 'brown:sync-all:running';
const SYNC_LOCK_S = 1_800;

export interface BrownSyncAllJob {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  running: boolean;
  total: number;
  done: number;
  stopped: string | null;
  results: BrownSyncAllRow[];
}

/** What a "sync all stores" run needs (the same for every store) */
export interface BrownSyncAllInput { devKid: string; accessToken: string; dataEncryption?: string; apiUrl?: string; username?: string; groupIds?: string }

/** "420160070859702031, 620160270825902196" -> the BROWN group ids to ask for (empty = all, group_id "") */
export function brownGroupIds(v?: string): string[] {
  return [...new Set((v ?? '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))];
}

@Injectable()
export class BrownService {
  private readonly log = new Logger('BrownSync');
  /** Recent "sync all stores" runs (in memory; the last 5) */
  private readonly jobs = new Map<string, BrownSyncAllJob>();
  constructor(
    private readonly prisma: PrismaService,
    private readonly history: PriceHistoryService,
    private readonly pricing: GroupPricingService,
    private readonly apiLog: ApiLogService,
    @Optional() private readonly redis?: RedisBus,
  ) {}

  /** The address used when the Sync dialog leaves API URL empty. */
  settings() {
    return { menuUrl: brownConfig.menuUrl, storesUrl: brownConfig.storesUrl };
  }

  /**
   * Calls a BROWN menu API for one BROWN store, once per BROWN group id (or once with group_id "" when none are given),
   * and joins the groups of all answers into one menu.
   */
  async fetchMenu(brownStoreId: string, devKid: string, accessToken: string, dataEncryption?: string, apiUrl?: string, username?: string, groupIds: string[] = []): Promise<unknown> {
    const ids = groupIds.length ? groupIds : [''];
    if (ids.length === 1) return this.fetchMenuPart(brownStoreId, devKid, accessToken, dataEncryption, apiUrl, username, ids[0]);
    const groups: unknown[] = [];
    for (const gid of ids) {
      const part = await this.fetchMenuPart(brownStoreId, devKid, accessToken, dataEncryption, apiUrl, username, gid);
      const g = findGroups(part);
      if (!g) {
        parseBrownMenu(part); // throws the BROWN error message
      }
      groups.push(...(g ?? []));
    }
    return { code: 100, result: { groups } };
  }

  /**
   * One BROWN menu request. Request bodies, by address:
   *  - Client_API .../brown_pos_menu_listing/ (POS menu with sizes, options, add-ons; the default):
   *      { dev_kid, function: list_item_menu_full, datas: { data_encryption, access_token, action, group_id, store_id, service_type: pickup } }
   *  - API_V16 .../brown_pos_menu_listing/ or .../brown_app_menu_listing/ (flat fields with username)
   *  - Client_API .../item_menu/ (older): { dev_kid, function: list_item_menu, datas: { store_id, menu_id, action, access_token, data_encryption } }
   */
  private async fetchMenuPart(brownStoreId: string, devKid: string, accessToken: string, dataEncryption: string | undefined, apiUrl: string | undefined, username: string | undefined, groupId: string): Promise<unknown> {
    const url = this.checkUrl(apiUrl || brownConfig.menuUrl);
    const dataEnc = dataEncryption || brownDataEnc(accessToken, devKid);
    const posApi = /brown_pos_menu_listing/i.test(url.pathname);
    const action = posApi ? 'list_item_menu_full' : 'list_item_menu';
    const flat = /_menu_listing/i.test(url.pathname) && !/client_api/i.test(url.pathname);
    const body = flat
      ? {
          dev_kid: devKid, username: username ?? '', data_enc: dataEnc, user_access_token: accessToken,
          action, store_id: brownStoreId, service_type: posApi ? 'pickup' : '', ...(posApi && { group_id: groupId }),
        }
      : posApi
        ? {
            dev_kid: devKid,
            function: action,
            datas: { data_encryption: dataEnc, access_token: accessToken, action, group_id: groupId, store_id: brownStoreId, service_type: 'pickup' },
          }
        : {
            dev_kid: devKid,
            function: action,
            datas: { store_id: brownStoreId, menu_id: '', action, access_token: accessToken, data_encryption: dataEnc },
          };
    let res: Response;
    let text: string;
    try {
      ({ res, text } = await this.apiLog.fetchOut(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(brownConfig.timeoutMs),
      }, 'Menu sync'));
    } catch (e) {
      const why = (e as Error).name === 'TimeoutError' ? 'no answer in time' : ((e as any).cause?.code ?? (e as Error).message);
      throw new UnprocessableEntityException(`Cannot reach the BROWN API (${url.host}): ${why}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new UnprocessableEntityException(`The BROWN API answered ${res.status} but not with JSON: ${text.slice(0, 160)}`);
    }
  }

  /**
   * The API URL comes from an admin, but the POS server sends the request, so it must not point at the
   * POS itself or its own containers (database, Redis...). Office addresses such as 192.168.x.x are allowed.
   */
  checkUrl(raw: string): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new BadRequestException('API URL is not a valid address');
    }
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const blocked =
      !['http:', 'https:'].includes(url.protocol) ||
      ['localhost', 'api', 'web', 'postgres', 'redis', 'cloudflared', 'quicktunnel', 'loki', 'grafana', 'ml-detector', 'metadata.google.internal'].includes(host) ||
      host.endsWith('.localhost') ||
      /^(127\.|0\.|169\.254\.)/.test(host) ||
      host === '::1' || host === '0.0.0.0';
    if (blocked) throw new BadRequestException(`API URL cannot point at ${host}: use the BROWN server's address`);
    return url;
  }

  /**
   * BROWN group -> top-level category, BROWN category -> category under it (Beverages > Hot Coffee).
   * A top-level category with the category's name (made by an older sync, or by hand) is moved under its group,
   * so it keeps its id: promotions and reports that use it keep working.
   */
  private async syncCategories(tx: Prisma.TransactionClient, items: BrownItem[]) {
    const pairs = [...new Map(items.map((i) => [catKey(i), i])).values()];
    const groups = [...new Set(pairs.map((i) => i.group).filter((g): g is string => !!g))];
    const top = await tx.category.findMany({ where: { parentId: null }, select: { id: true, name: true, _count: { select: { children: true } } } });
    const topBy = new Map(top.map((c) => [c.name.toLowerCase(), c]));
    let created = 0;
    const groupId = new Map<string, string>();
    // icons: the group's image on the group; the category's icon and selected icon on the category
    const icons = new Map<string, { imageUrl: string | null; activeImageUrl: string | null }>();
    for (const g of groups) {
      let id = topBy.get(g.toLowerCase())?.id;
      if (!id) {
        id = (await tx.category.create({ data: { name: g }, select: { id: true } })).id;
        created++;
      }
      groupId.set(g, id);
      const img = pairs.find((i) => i.group === g && i.groupImage)?.groupImage ?? null;
      if (img) icons.set(id, { imageUrl: img, activeImageUrl: null });
    }
    const groupIds = new Set(groupId.values());
    const children = groupIds.size ? await tx.category.findMany({ where: { parentId: { in: [...groupIds] } }, select: { id: true, name: true, parentId: true } }) : [];
    const childBy = new Map(children.map((c) => [`${c.parentId}\u0000${c.name.toLowerCase()}`, c.id]));
    const moved = new Set<string>();
    const catId = new Map<string, string>();
    for (const i of pairs) {
      const parentId = i.group ? groupId.get(i.group)! : null;
      let id = parentId ? childBy.get(`${parentId}\u0000${i.category.toLowerCase()}`) : topBy.get(i.category.toLowerCase())?.id;
      if (!id && parentId) {
        // an older flat category of this name: move it under its group (once; not a group itself, no sub-categories)
        const old = topBy.get(i.category.toLowerCase());
        if (old && !groupIds.has(old.id) && !moved.has(old.id) && !old._count.children) {
          await tx.category.update({ where: { id: old.id }, data: { parentId } });
          moved.add(old.id);
          id = old.id;
        }
      }
      if (!id) {
        id = (await tx.category.create({ data: { name: i.category, parentId }, select: { id: true } })).id;
        created++;
      }
      if (!parentId) topBy.set(i.category.toLowerCase(), { id, name: i.category, _count: { children: 0 } });
      catId.set(catKey(i), id);
      if (i.categoryIcon || i.categoryActiveIcon) icons.set(id, { imageUrl: i.categoryIcon, activeImageUrl: i.categoryActiveIcon });
    }
    // BROWN's icons replace the old ones when they differ (no icon from BROWN: the category keeps its own)
    if (icons.size) {
      const have = await tx.category.findMany({ where: { id: { in: [...icons.keys()] } }, select: { id: true, imageUrl: true, activeImageUrl: true } });
      for (const c of have) {
        const want = icons.get(c.id)!;
        const data = {
          ...(want.imageUrl && want.imageUrl !== c.imageUrl && { imageUrl: want.imageUrl }),
          ...(want.activeImageUrl && want.activeImageUrl !== c.activeImageUrl && { activeImageUrl: want.activeImageUrl }),
        };
        if (Object.keys(data).length) await tx.category.update({ where: { id: c.id }, data });
      }
    }
    return { catId, created };
  }

  /** Adds new items, updates existing ones (same SKU), and lists all of them in the store. */
  /** Sync one store's menu, recording every price it changes. */
  async sync(storeId: string, dto: BrownSyncDto): Promise<BrownSyncResult> {
    const store = await this.prisma.store.findUnique({ where: { id: storeId }, select: { code: true } });
    return this.history.track(null, { source: 'BROWN_SYNC', userName: 'BROWN sync', note: `menu of ${store?.code ?? 'store'}` }, () => this.syncMenu(storeId, dto));
  }

  private async syncMenu(storeId: string, dto: BrownSyncDto): Promise<BrownSyncResult> {
    const store = await this.prisma.store.findUniqueOrThrow({ where: { id: storeId }, select: { id: true, code: true, externalId: true, groupId: true } });
    // prices are set per price group: BROWN's prices for this outlet become its store group's price group's prices
    if (!store.groupId) throw new BadRequestException(`Put ${store.code} in a store group first (Admin → Store groups): BROWN prices are saved to the store's group`);
    const storeGroupId = store.groupId;
    const brownStoreId = dto.brownStoreId?.trim() || store.externalId;
    if (brownStoreId && brownStoreId !== store.externalId) {
      const other = await this.prisma.store.findFirst({ where: { externalId: brownStoreId, id: { not: storeId } }, select: { code: true } });
      if (other) throw new ConflictException(`BROWN store id ${brownStoreId} already belongs to store ${other.code}`);
    }

    let response: unknown = dto.response;
    let items: ReturnType<typeof parseBrownMenu>;
    try {
      if (!response) {
        if (!brownStoreId) throw new BadRequestException('Enter the BROWN store id');
        response = await this.fetchMenu(brownStoreId, dto.devKid!, dto.accessToken!, dto.dataEncryption, dto.apiUrl?.trim(), dto.username?.trim(), brownGroupIds(dto.groupIds));
      }
      items = parseBrownMenu(response);
      if (!items.length) throw new UnprocessableEntityException(`The BROWN menu has no items for this store. ${describeMenu(response)}`);
    } catch (e) {
      // the reason, so `docker compose logs api` shows why a sync failed (messages never hold the token)
      this.log.warn(`BROWN sync of store ${store.code} failed: ${(e as Error).message}`);
      throw e;
    }

    const result = await this.prisma.$transaction(
      async (tx) => {
        if (brownStoreId && brownStoreId !== store.externalId) await tx.store.update({ where: { id: storeId }, data: { externalId: brownStoreId } });

        // the store group's price group (a group without one gets one)
        const priceGroupId = (await resolvePriceGroups(tx, [storeGroupId])).get(storeGroupId)!;
        const { catId, created: categoriesCreated } = await this.syncCategories(tx, items);
        const catOf = (i: BrownItem) => catId.get(catKey(i))!;

        // Products: same SKU = update name, picture and category; new SKU = create (no stock tracking, no recipe yet)
        const existing = await tx.product.findMany({
          where: { sku: { in: items.map((i) => i.sku) } },
          select: { id: true, sku: true, name: true, imageUrl: true, categoryId: true, sellPrice: true },
        });
        const bySku = new Map(existing.map((p) => [p.sku, p]));
        let updated = 0;
        for (const i of items) {
          const p = bySku.get(i.sku);
          if (!p) continue;
          const data = {
            ...(p.name !== i.name && { name: i.name }),
            // a photo uploaded in the portal (kept on this server) is not replaced by BROWN's picture
            ...(i.imageUrl && p.imageUrl !== i.imageUrl && !p.imageUrl?.startsWith('/api/v1/products/') && { imageUrl: i.imageUrl }),
            ...(p.categoryId !== catOf(i) && { categoryId: catOf(i) }),
          };
          if (Object.keys(data).length) {
            await tx.product.update({ where: { id: p.id }, data });
            updated++;
          }
        }
        const fresh = items.filter((i) => !bySku.has(i.sku));
        if (fresh.length) {
          await tx.product.createMany({
            data: fresh.map((i) => ({ sku: i.sku, name: i.name, categoryId: catOf(i), sellPrice: i.price, imageUrl: i.imageUrl, trackStock: false, unit: 'pcs' })),
            skipDuplicates: true,
          });
        }
        const products = await tx.product.findMany({ where: { sku: { in: items.map((i) => i.sku) } }, select: { id: true, sku: true, sellPrice: true } });
        const prod = new Map(products.map((p) => [p.sku, p]));

        // The store sells every item; its price is saved as the store group's price when it differs from the base price
        const inv = await tx.inventory.findMany({ where: { storeId, productId: { in: products.map((p) => p.id) } }, select: { productId: true, isListed: true } });
        const invBy = new Map(inv.map((v) => [v.productId, v]));
        const gp = await tx.groupPrice.findMany({ where: { priceGroupId, productId: { in: products.map((p) => p.id) } }, select: { productId: true, price: true } });
        const gpBy = new Map(gp.map((g) => [g.productId, Number(g.price)]));
        let added = 0;
        let storePrices = 0;
        const create: { storeId: string; productId: string; isListed: boolean }[] = [];
        for (const i of items) {
          const p = prod.get(i.sku)!;
          const override = Math.abs(Number(p.sellPrice) - i.price) < 0.005 ? null : i.price;
          if (override !== null) storePrices++;
          const had = gpBy.get(p.id) ?? null;
          if (override === null && had !== null) await tx.groupPrice.delete({ where: { priceGroupId_productId: { priceGroupId, productId: p.id } } });
          else if (override !== null && (had === null || Math.abs(had - override) >= 0.005)) {
            await tx.groupPrice.upsert({ where: { priceGroupId_productId: { priceGroupId, productId: p.id } }, create: { priceGroupId, productId: p.id, price: override }, update: { price: override } });
          }
          const v = invBy.get(p.id);
          if (!v) {
            create.push({ storeId, productId: p.id, isListed: true });
            added++;
          } else if (!v.isListed) {
            added++;
            await tx.inventory.update({ where: { storeId_productId: { storeId, productId: p.id } }, data: { isListed: true } });
          }
        }
        if (create.length) await tx.inventory.createMany({ data: create, skipDuplicates: true });

        const optionsUpdated = await this.syncOptions(tx, priceGroupId, items.filter((i) => i.hasDetail), prod);
        const pointsUpdated = await this.syncPoints(tx, items, prod);
        // every store of the group gets the prices and options
        await this.pricing.syncGroup(tx, [storeGroupId], products.map((p) => p.id));

        return { categoriesCreated, productsCreated: fresh.length, productsUpdated: updated, addedToStore: added, storePrices, optionsUpdated, pointsUpdated };
      },
      { timeout: 120_000, maxWait: 10_000 },
    );
    this.log.log(`BROWN menu synced for ${store.code}: ${items.length} items, ${result.productsCreated} new, ${result.productsUpdated} updated, ${result.optionsUpdated} with new options`);
    return { store: store.code, brownStoreId: brownStoreId ?? null, items: items.length, ...result };
  }

  /**
   * Loyalty points of each item (get_point / spend_point per size). The item's rows are replaced by BROWN's when they
   * differ; an item BROWN sends no points for keeps the ones set in the portal. Changed items get a new updated_at,
   * so cashier screens download them again.
   */
  private async syncPoints(tx: Prisma.TransactionClient, items: BrownItem[], prod: Map<string, { id: string }>): Promise<number> {
    const known = items.filter((i) => i.points !== null);
    if (!known.length) return 0;
    const ids = known.map((i) => prod.get(i.sku)!.id);
    const rows = await tx.productPoints.findMany({ where: { productId: { in: ids } }, select: { productId: true, size: true, earn: true, redeem: true } });
    const key = (r: { size: string; earn: number; redeem: number }) => `${r.size}:${r.earn}:${r.redeem}`;
    const haveBy = new Map<string, string[]>();
    for (const r of rows) haveBy.set(r.productId, [...(haveBy.get(r.productId) ?? []), key(r)]);
    const changed: string[] = [];
    for (const i of known) {
      const pid = prod.get(i.sku)!.id;
      const want = i.points!.map(key).sort().join();
      if ((haveBy.get(pid) ?? []).sort().join() === want) continue;
      await tx.productPoints.deleteMany({ where: { productId: pid } });
      if (i.points!.length) await tx.productPoints.createMany({ data: i.points!.map((x) => ({ productId: pid, ...x })) });
      changed.push(pid);
    }
    if (changed.length) await tx.product.updateMany({ where: { id: { in: changed } }, data: { updatedAt: new Date() } });
    return changed.length;
  }

  /**
   * Sizes, options and add-ons from the full BROWN menu:
   *  - option groups and options are found or created by name (Size: S/M/L; BROWN option groups; add-on groups)
   *  - each item offers exactly its BROWN groups (replacing the ones it had)
   *  - the store group's rows in group_options say which options the item offers in its stores, at what price, and the default size
   * Changed items get a new updated_at, so cashier screens download them again.
   */
  private async syncOptions(tx: Prisma.TransactionClient, priceGroupId: string, items: BrownItem[], prod: Map<string, { id: string }>): Promise<number> {
    if (!items.length) return 0;

    // 1. Groups: Size (required), BROWN options (optional, one), add-ons (optional, several)
    const groupSpec = new Map<string, { minSelect: number; maxSelect: number; sortOrder: number; type: OptionGroupType }>();
    if (items.some((i) => i.sizes.length > 1)) groupSpec.set(SIZE_GROUP, { minSelect: 1, maxSelect: 1, sortOrder: 0, type: 'SIZE' });
    for (const i of items) {
      for (const m of i.modifiers) if (!groupSpec.has(m.group)) groupSpec.set(m.group, { minSelect: 0, maxSelect: 1, sortOrder: 10 + groupSpec.size, type: 'MODIFIER' });
      for (const a of i.addons) if (!groupSpec.has(a.group)) groupSpec.set(a.group, { minSelect: 0, maxSelect: 20, sortOrder: 50 + groupSpec.size, type: 'ADDON' });
    }
    const haveGroups = await tx.modifierGroup.findMany({ where: { name: { in: [...groupSpec.keys()] } }, select: { id: true, name: true } });
    const groupId = new Map(haveGroups.map((g) => [g.name, g.id]));
    for (const [name, spec] of groupSpec) if (!groupId.has(name)) groupId.set(name, (await tx.modifierGroup.create({ data: { name, ...spec }, select: { id: true } })).id);

    // 2. Options, found or created by name inside their group
    // group -> option name -> default price for a new option, and BROWN's code (addon_code / modifier_code)
    const wanted = new Map<string, Map<string, { price: number; code: string | null }>>();
    const want = (g: string, o: string, price = 0, code: string | null = null) => {
      const m = wanted.get(g) ?? new Map<string, { price: number; code: string | null }>();
      const had = m.get(o);
      if (!had) m.set(o, { price, code });
      else if (!had.code && code) had.code = code;
      wanted.set(g, m);
    };
    for (const i of items) {
      if (i.sizes.length > 1) for (const s of i.sizes) want(SIZE_GROUP, s.name);
      for (const m of i.modifiers) for (const o of m.options) want(m.group, o.name, 0, o.code);
      for (const a of i.addons) for (const o of a.options) want(a.group, o.name, o.price, o.code);
    }
    const optionId = new Map<string, string>(); // "group|option" -> id
    for (const [g, opts] of wanted) {
      const gid = groupId.get(g)!;
      const have = await tx.modifierOption.findMany({ where: { groupId: gid, name: { in: [...opts.keys()] } }, select: { id: true, name: true, code: true } });
      for (const o of have) {
        optionId.set(`${g}|${o.name}`, o.id);
        // keep BROWN's code up to date so orders can send it instead of the name
        const c = opts.get(o.name)?.code;
        if (c && c !== o.code) await tx.modifierOption.update({ where: { id: o.id }, data: { code: c } });
      }
      let sort = await tx.modifierOption.count({ where: { groupId: gid } });
      for (const [name, w] of opts) {
        if (optionId.has(`${g}|${name}`)) continue;
        const o = await tx.modifierOption.create({ data: { groupId: gid, name, code: w.code, priceDelta: w.price, sortOrder: ++sort }, select: { id: true } });
        optionId.set(`${g}|${name}`, o.id);
      }
    }

    // 3. Per item: its groups (in order) and this store's options with prices
    const productIds = items.map((i) => prod.get(i.sku)!.id);
    const [links, rows] = await Promise.all([
      tx.productModifierGroup.findMany({ where: { productId: { in: productIds } }, orderBy: { sortOrder: 'asc' }, select: { productId: true, groupId: true } }),
      tx.groupOption.findMany({ where: { priceGroupId, productId: { in: productIds } }, select: { id: true, productId: true, optionId: true, priceDelta: true, isDefault: true } }),
    ]);
    const linksBy = new Map<string, string[]>();
    for (const l of links) linksBy.set(l.productId, [...(linksBy.get(l.productId) ?? []), l.groupId]);
    const rowsBy = new Map<string, typeof rows>();
    for (const r of rows) rowsBy.set(r.productId, [...(rowsBy.get(r.productId) ?? []), r]);

    const changed: string[] = [];
    for (const i of items) {
      const pid = prod.get(i.sku)!.id;
      const groups: string[] = [];
      const desired = new Map<string, { price: number; isDefault: boolean }>();
      if (i.sizes.length > 1) {
        groups.push(groupId.get(SIZE_GROUP)!);
        for (const s of i.sizes) desired.set(optionId.get(`${SIZE_GROUP}|${s.name}`)!, { price: Math.round((s.price - i.price) * 100) / 100, isDefault: s.isDefault });
      }
      for (const m of i.modifiers) {
        groups.push(groupId.get(m.group)!);
        for (const o of m.options) desired.set(optionId.get(`${m.group}|${o.name}`)!, { price: 0, isDefault: false });
      }
      for (const a of i.addons) {
        if (!groups.includes(groupId.get(a.group)!)) groups.push(groupId.get(a.group)!);
        for (const o of a.options) desired.set(optionId.get(`${a.group}|${o.name}`)!, { price: o.price, isDefault: false });
      }
      const uniqueGroups = [...new Set(groups)];
      let itemChanged = false;

      // groups the item offers (same for every store): replaced when different
      if ((linksBy.get(pid) ?? []).join() !== uniqueGroups.join()) {
        await tx.productModifierGroup.deleteMany({ where: { productId: pid } });
        if (uniqueGroups.length) await tx.productModifierGroup.createMany({ data: uniqueGroups.map((g, n) => ({ productId: pid, groupId: g, sortOrder: n })) });
        await tx.product.update({ where: { id: pid }, data: { updatedAt: new Date() } });
        itemChanged = true;
      }
      // the store group's options and prices
      const current = rowsBy.get(pid) ?? [];
      const stale = current.filter((r) => !desired.has(r.optionId)).map((r) => r.id);
      if (stale.length) {
        await tx.groupOption.deleteMany({ where: { id: { in: stale } } });
        itemChanged = true;
      }
      const toCreate: Prisma.GroupOptionCreateManyInput[] = [];
      for (const [oid, want] of desired) {
        const row = current.find((r) => r.optionId === oid);
        if (!row) toCreate.push({ productId: pid, optionId: oid, priceGroupId, priceDelta: want.price, isDefault: want.isDefault });
        else if (Number(row.priceDelta) !== want.price || row.isDefault !== want.isDefault) {
          await tx.groupOption.update({ where: { id: row.id }, data: { priceDelta: want.price, isDefault: want.isDefault } });
          itemChanged = true;
        }
      }
      if (toCreate.length) {
        await tx.groupOption.createMany({ data: toCreate, skipDuplicates: true });
        itemChanged = true;
      }
      if (itemChanged) changed.push(pid);
    }
    // (the caller copies the group's options to its stores, so their cashier screens download them again)
    return changed.length;
  }

  /** Saves a run's progress in Redis, so any API copy can answer "how far is it?" */
  private saveJob(job: BrownSyncAllJob) {
    this.redis?.client()?.set(`brown:sync-all:${job.id}`, JSON.stringify(job), 'EX', SYNC_JOB_KEEP_S).catch(() => undefined);
  }

  private async findJob(id: string): Promise<BrownSyncAllJob | null> {
    const local = this.jobs.get(id);
    if (local) return local;
    const raw = await this.redis?.client()?.get(`brown:sync-all:${id}`).catch(() => null);
    return raw ? (JSON.parse(raw) as BrownSyncAllJob) : null;
  }

  /** The run going on now, on this copy or another one */
  private async runningJob(): Promise<BrownSyncAllJob | null> {
    const local = [...this.jobs.values()].find((j) => j.running);
    if (local) return local;
    const id = await this.redis?.client()?.get(SYNC_LOCK).catch(() => null);
    const job = id ? await this.findJob(id) : null;
    return job?.running ? job : null;
  }

  /** Starts syncing every active store that has a BROWN store id. Only one run at a time, across all API copies. */
  async startSyncAll(input: BrownSyncAllInput, onDone?: (job: BrownSyncAllJob) => void): Promise<BrownSyncAllJob> {
    const running = await this.runningJob();
    if (running) return running;
    const stores = await this.prisma.store.findMany({
      where: { isActive: true, externalId: { not: null } }, select: { id: true, code: true, name: true }, orderBy: { code: 'asc' },
    });
    if (!stores.length) throw new BadRequestException('No active store has a BROWN store id yet');
    const job: BrownSyncAllJob = { id: randomUUID(), startedAt: new Date().toISOString(), finishedAt: null, running: true, total: stores.length, done: 0, stopped: null, results: [] };
    // Claim the run; if another copy claimed one a moment ago, follow that one instead
    const redis = this.redis?.client();
    if (redis) {
      const claimed = await redis.set(SYNC_LOCK, job.id, 'EX', SYNC_LOCK_S, 'NX').catch(() => 'OK');
      if (claimed !== 'OK') {
        const other = await this.runningJob();
        if (other) return other;
      }
    }
    this.jobs.set(job.id, job);
    for (const id of [...this.jobs.keys()].slice(0, -5)) this.jobs.delete(id);
    this.saveJob(job);
    // the same data_encryption works for every store (it depends on the token and the month)
    const dataEncryption = input.dataEncryption || brownDataEnc(input.accessToken, input.devKid);
    void (async () => {
      let failedInARow = 0;
      for (const s of stores) {
        try {
          const r = await this.sync(s.id, { devKid: input.devKid, accessToken: input.accessToken, dataEncryption, apiUrl: input.apiUrl, username: input.username, groupIds: input.groupIds });
          job.results.push({ store: s.code, name: s.name, ok: true, items: r.items, productsCreated: r.productsCreated, productsUpdated: r.productsUpdated, optionsUpdated: r.optionsUpdated });
          failedInARow = 0;
        } catch (e) {
          job.results.push({ store: s.code, name: s.name, ok: false, error: (e as Error).message });
          failedInARow++;
        }
        job.done++;
        this.saveJob(job);
        redis?.expire(SYNC_LOCK, SYNC_LOCK_S).catch(() => undefined);
        // the same error 3 times in a row (BROWN unreachable, token expired...): stop instead of failing every store
        const last = job.results.slice(-3);
        if (failedInARow >= 3 && last.every((r) => r.error === last[0].error)) {
          job.stopped = `Stopped after 3 stores with the same error: ${last[0].error}`;
          break;
        }
      }
      job.running = false;
      job.finishedAt = new Date().toISOString();
      this.saveJob(job);
      redis?.del(SYNC_LOCK).catch(() => undefined);
      this.log.log(`BROWN sync all: ${job.results.filter((r) => r.ok).length} of ${job.total} stores synced${job.stopped ? ` (${job.stopped})` : ''}`);
      onDone?.(job);
    })();
    return job;
  }

  /** Progress of a "sync all stores" run, started on this API copy or another one */
  async syncAllStatus(id: string): Promise<BrownSyncAllJob> {
    const job = await this.findJob(id);
    if (!job) throw new NotFoundException('This sync run is not known (the server may have restarted). Start it again.');
    return job;
  }

}
