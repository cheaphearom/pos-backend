// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { UnprocessableEntityException, BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { OptionGroupType, Prisma } from '@prisma/client';
import { brownConfig, REPORT_TIMEZONE } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { PriceHistoryService } from '../prices/price-history.module';
import { GroupPricingService } from '../store-groups/group-pricing.service';
import { BrownMenuSyncDto } from './brown.dto';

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
  /** Items response only: false = blocked in BROWN (the product is made inactive); undefined = not changed */
  active?: boolean;
  /** Items response only: the category comes from BROWN's item category (FOOD, DRINK...), so it is used only for new
   *  products; existing products keep the category they have (set by hand or by the menu sync) */
  keepCategory?: boolean;
  /** Items response only: `points` holds the redeem points alone; the earn points set in the portal are kept */
  redeemOnly?: boolean;
  /** Items response only: the drink this size belongs to (FD-0836-2S -> FD-0836), its tile name and this size
   *  (1S Small, 2S Medium, 3S Large). null = not a sized item */
  baseCode?: string | null;
  baseName?: string | null;
  sizeName?: string | null;
  /** Items response only: no itemPrices row (in effect today), so not sold in the synced price group */
  notSold?: boolean;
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
  if (!groups.length) return `BROWN answered${head ? ` (${head})` : ''} with an empty menu (0 groups). Copy the whole response again from Postman.`;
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

/** Today's date (YYYY-MM-DD) where the business is (REPORT_TIMEZONE) */
export function todayLocal(timeZone = REPORT_TIMEZONE, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/**
 * The itemPrices row in effect on `today`: starting date on or before it and no ending date (0001-01-01) or one on
 * or after it; several (BROWN normally sends one): the latest starting date. None: the item is not sold in the
 * synced price group. Its price is unitPriceInclVAT.
 */
export function currentItemPrice(rows: unknown, today: string): number | null {
  const ok = (Array.isArray(rows) ? rows : []).filter((r: any) => {
    const from = String(r?.startingDate ?? '').slice(0, 10), to = String(r?.endingDate ?? '').slice(0, 10);
    return (!from || from <= today) && (!to || to.startsWith('0001') || to >= today);
  });
  ok.sort((a: any, b: any) => String(b?.startingDate ?? '').localeCompare(String(a?.startingDate ?? '')));
  return ok.length ? money(ok[0]?.unitPriceInclVAT ?? ok[0]?.unitPrice) : null;
}

/** The BROWN items response: { "@odata.count": 793, "value": [ { number, displayName, itemPrices, itemModifiers, ... } ] } */
export function isItemsResponse(v: unknown): boolean {
  const list = (v as any)?.value;
  return Array.isArray(list) && list.some((x: any) => x && typeof x === 'object' && 'number' in x && ('itemPrices' in x || 'unitPrice' in x));
}

/** "Modifier" and "Modify" are the same choice for the cashier */
const subGroupName = (v: unknown) => {
  const n = groupName(v);
  return /^modif(y|ier)s?$/i.test(n) ? 'Modify' : n;
};

/** LS size codes at the end of an item number: FD-0836-1S = Small */
const SIZE_BY_SUFFIX: Record<string, string> = { '1S': 'Small', '2S': 'Medium', '3S': 'Large' };
/** The size word at the end of a name ("Latte-Medium"; BROWN once spelled it "Meduim") */
const NAME_SIZE = /\s*-\s*(small|medium|meduim|large)\s*$/i;

/** Base code, base name and size of an item: FD-0836-2S "Pidor Coffee Frappe-Medium" -> FD-0836, Pidor Coffee Frappe, Medium */
export function brownSize(number: string, name: string): { baseCode: string | null; baseName: string | null; sizeName: string | null } {
  const m = /^(.+)-([123]S)$/i.exec(number);
  const fromName = NAME_SIZE.exec(name)?.[1]?.toLowerCase();
  const sizeName = m ? SIZE_BY_SUFFIX[m[2].toUpperCase()] : fromName ? (fromName === 'meduim' ? 'Medium' : fromName[0].toUpperCase() + fromName.slice(1)) : null;
  if (!m) return { baseCode: null, baseName: null, sizeName: null };
  return { baseCode: m[1].slice(0, 50), baseName: name.replace(NAME_SIZE, '').trim().slice(0, 200) || name, sizeName };
}

/**
 * The items of a BROWN items response, one per item number. Each size is its own item (FF-0715-1S is the Small),
 * so an item has no sizes. The price is itemPrices[].unitPriceInclVAT (the row in effect today, see
 * currentItemPrice); an item with no such row is not sold in the price group picked in the sync (notSold).
 * unitPrice and storeGroup are not used. Each item modifier sub-group ("Modify", "Extra") becomes an option group:
 * choices with a price are paid extras, the others free choices.
 */
export function parseBrownItems(response: unknown, today = todayLocal()): BrownItem[] {
  const out = new Map<string, BrownItem>();
  for (const it of (response as any)?.value ?? []) {
    const sku = clean(it?.number, 51);
    if (!sku || sku.length > 50 || out.has(sku)) continue;
    const price = currentItemPrice(it?.itemPrices, today);
    const modifiers = new Map<string, Map<string, string | null>>();
    const addons = new Map<string, Map<string, { price: number; code: string | null }>>();
    for (const m of Array.isArray(it?.itemModifiers) ? it.itemModifiers : []) {
      for (const g of Array.isArray(m?.itemSubModifiers) ? m.itemSubModifiers : []) {
        const name = subGroupName(g?.description) || subGroupName(String(g?.infocodePrompt ?? '').replace(/^select\s+/i, '')) || 'Options';
        for (const o of Array.isArray(g?.infocodeSubCodes) ? g.infocodeSubCodes : []) {
          const opt = clean(o?.description, 60);
          if (!opt) continue;
          const code = clean(o?.triggerCode, 40) || null;
          const p = money(o?.totalAmount) ?? 0;
          if (p > 0) {
            const map = addons.get(name) ?? new Map<string, { price: number; code: string | null }>();
            if (!map.has(opt)) map.set(opt, { price: p, code });
            addons.set(name, map);
          } else {
            const map = modifiers.get(name) ?? new Map<string, string | null>();
            if (!map.has(opt)) map.set(opt, code);
            modifiers.set(name, map);
          }
        }
      }
    }
    out.set(sku, {
      sku,
      name: clean(it?.displayName, 200) || clean(it?.displayName2, 200) || sku,
      group: null,
      category: clean(it?.itemCategoryCode, 100) || 'BROWN',
      imageUrl: null,
      groupImage: null,
      categoryIcon: null,
      categoryActiveIcon: null,
      points: it?.unitRedeem !== undefined ? [{ size: '', earn: 0, redeem: pts(it.unitRedeem) }] : null,
      price: price ?? 0,
      ...(price === null && { notSold: true }),
      // the response lists every item's modifiers: an item with none offers none
      hasDetail: true,
      sizes: [],
      modifiers: [...modifiers].map(([group, map]) => ({ group, options: [...map].map(([n, c]) => ({ name: n, code: c })) })),
      addons: [...addons].map(([group, map]) => ({ group, options: [...map].map(([n, o]) => ({ name: n, price: o.price, code: o.code })) })),
      active: it?.blocked !== true,
      keepCategory: true,
      redeemOnly: true,
      ...brownSize(sku, clean(it?.displayName, 200) || clean(it?.displayName2, 200) || sku),
      modified: String(it?.lastModifiedDateTime ?? ''),
    } as BrownItem & { modified: string });
  }
  // the sizes of one drink get one tile name: the one most of them have (a tie: the most recently changed item's)
  const byBase = new Map<string, (BrownItem & { modified: string })[]>();
  for (const i of out.values() as Iterable<BrownItem & { modified: string }>) if (i.baseCode) byBase.set(i.baseCode, [...(byBase.get(i.baseCode) ?? []), i]);
  for (const sizes of byBase.values()) {
    if (sizes.length < 2) continue;
    const votes = new Map<string, { n: number; latest: string }>();
    for (const i of sizes) {
      const v = votes.get(i.baseName!) ?? { n: 0, latest: '' };
      votes.set(i.baseName!, { n: v.n + 1, latest: i.modified > v.latest ? i.modified : v.latest });
    }
    const name = [...votes].sort((a, b) => b[1].n - a[1].n || b[1].latest.localeCompare(a[1].latest))[0][0];
    for (const i of sizes) i.baseName = name;
  }
  return [...out.values()].map(({ modified: _, ...i }: any) => i as BrownItem);
}

/** A price the sync sets or changes in the price group */
export interface BrownPriceChange { sku: string; name: string; old: number | null; new: number }

export interface BrownMenuSyncResult {
  /** true: the preview (nothing was saved) */
  preview: boolean;
  priceGroup: { id: string; code: string; name: string; kind: string };
  items: number;
  categoriesCreated: number;
  productsCreated: number;
  productsUpdated: number;
  /** Prices set or changed in the price group; the rest were already the same */
  pricesChanged: number;
  pricesSame: number;
  /** Stores whose items the sync lists (ALL-P: every store), and how many items were newly listed in them */
  stores: { code: string; name: string }[];
  addedToStores: number;
  /** Items whose sizes, options or add-ons changed in the price group */
  optionsUpdated: number;
  /** Items whose loyalty points changed */
  pointsUpdated: number;
  /** Items response: items with no price (itemPrices) in this price group, so not sold there and skipped */
  notSold: number;
  /** Of those, products an earlier sync had put in this price group: its price removed, taken off its stores */
  removed: { sku: string; name: string }[];
  /** Store listings removed for them */
  unlistedFromStores: number;
  /** New products and price changes, to check before syncing (the first 500 of each) */
  newProducts: { sku: string; name: string; price: number }[];
  priceChanges: BrownPriceChange[];
}

/** Thrown inside the preview's transaction so nothing it wrote is kept */
class PreviewDone extends Error {
  constructor(readonly result: BrownMenuSyncResult) {
    super('preview');
  }
}
const LIST_MAX = 500;

@Injectable()
export class BrownService {
  private readonly log = new Logger('BrownSync');
  constructor(
    private readonly prisma: PrismaService,
    private readonly history: PriceHistoryService,
    private readonly pricing: GroupPricingService,
  ) {}

  /** The address used when the store sync dialog leaves API URL empty. */
  settings() {
    return { storesUrl: brownConfig.storesUrl };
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

  /** What the sync would do, without saving anything */
  async preview(dto: BrownMenuSyncDto): Promise<BrownMenuSyncResult> {
    const items = this.items(dto.response);
    try {
      await this.prisma.$transaction(async (tx) => {
        throw new PreviewDone(await this.apply(tx, dto.priceGroupId, items, true));
      }, { timeout: 120_000, maxWait: 10_000 });
    } catch (e) {
      if (e instanceof PreviewDone) return e.result;
      throw e;
    }
    throw new Error('preview did not run');
  }

  /** Saves the products, categories, sizes, options, points and the price group's prices, recording every price it changes. */
  async sync(dto: BrownMenuSyncDto): Promise<BrownMenuSyncResult> {
    const items = this.items(dto.response);
    const pg = await this.prisma.priceGroup.findUnique({ where: { id: dto.priceGroupId }, select: { code: true } });
    const r = await this.history.track(null, { source: 'BROWN_SYNC', userName: 'BROWN sync', note: `menu into ${pg?.code ?? 'price group'}` }, () =>
      this.prisma.$transaction((tx) => this.apply(tx, dto.priceGroupId, items, false), { timeout: 120_000, maxWait: 10_000 }),
    );
    this.log.log(`BROWN menu synced into ${r.priceGroup.code}: ${r.items} items, ${r.productsCreated} new, ${r.productsUpdated} updated, ${r.pricesChanged} prices changed`);
    return r;
  }

  /** The menu items of a pasted response, or why there are none */
  private items(response: unknown): BrownItem[] {
    if (isItemsResponse(response)) {
      const items = parseBrownItems(response);
      if (!items.some((i) => !i.notSold)) throw new UnprocessableEntityException('No item in the BROWN items response has a price (itemPrices with unitPriceInclVAT in effect today), so none is sold in this price group.');
      return items;
    }
    const items = parseBrownMenu(response);
    if (!items.length) throw new UnprocessableEntityException(`The BROWN menu has no items. ${describeMenu(response)}`);
    return items;
  }

  /**
   * Stores whose items the sync lists: a walk-in price group, the stores whose store group selects it; ALL-P, every
   * store (it is each store's price for products missing in its own price group). DP-P is not a store's price: none.
   */
  private async storesOf(tx: Prisma.TransactionClient, pg: { id: string; kind: string }) {
    const select = { id: true, code: true, name: true } as const;
    if (pg.kind === 'STORE') return tx.store.findMany({ where: { group: { priceGroupId: pg.id } }, select, orderBy: { code: 'asc' } });
    if (pg.kind === 'ALL') return tx.store.findMany({ select, orderBy: { code: 'asc' } });
    return [];
  }

  private async apply(tx: Prisma.TransactionClient, priceGroupId: string, all: BrownItem[], preview: boolean): Promise<BrownMenuSyncResult> {
    const pg = await tx.priceGroup.findUnique({ where: { id: priceGroupId }, select: { id: true, code: true, name: true, kind: true } });
    if (!pg) throw new NotFoundException('Price group not found');
    // items response: an item with no price in this price group is not sold there; nothing is made for it
    const items = all.filter((i) => !i.notSold);
    const notSold = all.filter((i) => i.notSold);
    // Products: same SKU = update name, picture and category; new SKU = create (no stock tracking, no recipe yet)
    const existing = await tx.product.findMany({
      where: { sku: { in: items.map((i) => i.sku) } },
      select: { id: true, sku: true, name: true, imageUrl: true, categoryId: true, isActive: true, baseCode: true, baseName: true, sizeName: true },
    });
    const bySku = new Map(existing.map((p) => [p.sku, p]));
    // an existing product that keeps its category needs none from BROWN
    const { catId, created: categoriesCreated } = await this.syncCategories(tx, items.filter((i) => !i.keepCategory || !bySku.has(i.sku)));
    const catOf = (i: BrownItem) => catId.get(catKey(i))!;
    let updated = 0;
    for (const i of items) {
      const p = bySku.get(i.sku);
      if (!p) continue;
      const data = {
        ...(p.name !== i.name && { name: i.name }),
        // a photo uploaded in the portal (kept on this server) is not replaced by BROWN's picture
        ...(i.imageUrl && p.imageUrl !== i.imageUrl && !p.imageUrl?.startsWith('/api/v1/products/') && { imageUrl: i.imageUrl }),
        ...(!i.keepCategory && p.categoryId !== catOf(i) && { categoryId: catOf(i) }),
        ...(i.active !== undefined && p.isActive !== i.active && { isActive: i.active }),
        ...(i.baseCode !== undefined && p.baseCode !== i.baseCode && { baseCode: i.baseCode }),
        ...(i.baseName !== undefined && p.baseName !== i.baseName && { baseName: i.baseName }),
        ...(i.sizeName !== undefined && p.sizeName !== i.sizeName && { sizeName: i.sizeName }),
      };
      if (Object.keys(data).length) {
        await tx.product.update({ where: { id: p.id }, data });
        updated++;
      }
    }
    const fresh = items.filter((i) => !bySku.has(i.sku));
    if (fresh.length) {
      // a new product's normal price is the BROWN price it first comes with
      await tx.product.createMany({
        data: fresh.map((i) => ({ sku: i.sku, name: i.name, categoryId: catOf(i), sellPrice: i.price, imageUrl: i.imageUrl, trackStock: false, unit: 'pcs', isActive: i.active ?? true, baseCode: i.baseCode ?? null, baseName: i.baseName ?? null, sizeName: i.sizeName ?? null })),
        skipDuplicates: true,
      });
    }
    const products = await tx.product.findMany({ where: { sku: { in: items.map((i) => i.sku) } }, select: { id: true, sku: true } });
    const prod = new Map(products.map((p) => [p.sku, p]));
    const productIds = products.map((p) => p.id);

    // Prices: every item gets the BROWN price in the chosen price group
    const gp = await tx.groupPrice.findMany({ where: { priceGroupId, productId: { in: productIds } }, select: { productId: true, price: true } });
    const gpBy = new Map(gp.map((g) => [g.productId, Number(g.price)]));
    const priceChanges: BrownPriceChange[] = [];
    let pricesSame = 0;
    for (const i of items) {
      const pid = prod.get(i.sku)!.id;
      const had = gpBy.get(pid) ?? null;
      if (had !== null && Math.abs(had - i.price) < 0.005) {
        pricesSame++;
        continue;
      }
      priceChanges.push({ sku: i.sku, name: i.name, old: had, new: i.price });
      await tx.groupPrice.upsert({
        where: { priceGroupId_productId: { priceGroupId, productId: pid } },
        create: { priceGroupId, productId: pid, price: i.price },
        update: { price: i.price },
      });
    }

    // The stores of the price group sell every item
    const stores = await this.storesOf(tx, pg);
    let addedToStores = 0;
    if (stores.length) {
      const storeIds = stores.map((s) => s.id);
      const relisted = await tx.inventory.updateMany({ where: { storeId: { in: storeIds }, productId: { in: productIds }, isListed: false }, data: { isListed: true } });
      const created = await tx.inventory.createMany({
        data: storeIds.flatMap((storeId) => productIds.map((productId) => ({ storeId, productId, isListed: true }))),
        skipDuplicates: true,
      });
      addedToStores = relisted.count + created.count;
    }

    // Not sold in this price group any more: an earlier sync's price and size / add-on rows go, and the group's stores
    // stop selling it unless they still have a price for it (their own price group's, or ALL-P's)
    const gone = notSold.length
      ? await tx.product.findMany({
          where: { sku: { in: notSold.map((i) => i.sku) }, OR: [{ groupPrices: { some: { priceGroupId } } }, { groupOptions: { some: { priceGroupId } } }] },
          select: { id: true, sku: true, name: true },
        })
      : [];
    let unlistedFromStores = 0;
    if (gone.length) {
      const goneIds = gone.map((p) => p.id);
      await tx.groupPrice.deleteMany({ where: { priceGroupId, productId: { in: goneIds } } });
      await tx.groupOption.deleteMany({ where: { priceGroupId, productId: { in: goneIds } } });
      if (stores.length) {
        const allp = await tx.priceGroup.findFirst({ where: { kind: 'ALL' }, select: { id: true } });
        const priced = await tx.groupPrice.findMany({ where: { productId: { in: goneIds } }, select: { priceGroupId: true, productId: true } });
        const has = new Set(priced.map((g) => `${g.priceGroupId}:${g.productId}`));
        const own = await tx.store.findMany({ where: { id: { in: stores.map((s) => s.id) } }, select: { id: true, group: { select: { priceGroupId: true } } } });
        const byPg = new Map<string | null, string[]>();
        for (const st of own) {
          const k = st.group?.priceGroupId ?? null;
          byPg.set(k, [...(byPg.get(k) ?? []), st.id]);
        }
        for (const [ownPg, storeIds] of byPg) {
          const drop = goneIds.filter((pid) => !(ownPg && has.has(`${ownPg}:${pid}`)) && !(allp && has.has(`${allp.id}:${pid}`)));
          if (drop.length) unlistedFromStores += (await tx.inventory.updateMany({ where: { storeId: { in: storeIds }, productId: { in: drop }, isListed: true }, data: { isListed: false } })).count;
        }
      }
      // cashier screens download them again
      await tx.product.updateMany({ where: { id: { in: goneIds } }, data: { updatedAt: new Date() } });
    }

    const optionsUpdated = await this.syncOptions(tx, priceGroupId, items.filter((i) => i.hasDetail), prod);
    const pointsUpdated = await this.syncPoints(tx, items, prod);
    // every store using the price group gets the prices and options (a preview is rolled back: no need)
    if (!preview) await this.pricing.syncPriceGroups(tx, [priceGroupId], [...productIds, ...gone.map((p) => p.id)]);

    return {
      preview,
      priceGroup: { id: pg.id, code: pg.code, name: pg.name, kind: pg.kind },
      items: items.length,
      categoriesCreated,
      productsCreated: fresh.length,
      productsUpdated: updated,
      pricesChanged: priceChanges.length,
      pricesSame,
      stores: stores.map((s) => ({ code: s.code, name: s.name })),
      addedToStores,
      optionsUpdated,
      pointsUpdated,
      notSold: notSold.length,
      removed: gone.slice(0, LIST_MAX).map((p) => ({ sku: p.sku, name: p.name })),
      unlistedFromStores,
      newProducts: fresh.slice(0, LIST_MAX).map((i) => ({ sku: i.sku, name: i.name, price: i.price })),
      priceChanges: priceChanges.slice(0, LIST_MAX),
    };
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
      if (i.redeemOnly) {
        // only the redeem points come from BROWN: keep each row's earn points (one-size row: size "")
        const have = rows.filter((r) => r.productId === pid);
        const redeem = i.points![0]?.redeem ?? 0;
        const one = have.find((r) => r.size === '');
        if (have.length > 1 || (one ? one.redeem === redeem : !redeem)) continue;
        if (one) await tx.productPoints.updateMany({ where: { productId: pid, size: '' }, data: { redeem } });
        else await tx.productPoints.create({ data: { productId: pid, size: '', earn: 0, redeem } });
        changed.push(pid);
        continue;
      }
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
}
