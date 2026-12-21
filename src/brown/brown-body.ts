// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * BROWN's own checkout body (the one its app already sends to its LS checkout), accepted by POST /brown/quote as is:
 *
 *   { store_id, foods: [{ foodcode, sizecode, qty, isfree, modifycode: [], addon: [] }], coupon_n, customer_type,
 *     card_number, payment_option, idempotency_key, service, table_number, address_type, address, ilat, ilong,
 *     zone_id, source, dev_kid, username, user_access_token, data_enc }
 *
 * It is turned into the POS cart (BrownQuoteDto). BROWN's own sign-in fields (dev_kid, username, user_access_token,
 * data_enc) are for BROWN's system: the POS uses its API key, so they are dropped here and never saved or logged.
 * The app's own price and DiscountP are not used: the POS prices the cart.
 */
import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync, ValidationError } from 'class-validator';
import { createHash } from 'crypto';
import type { BrownQuoteDto } from './brown-orders';

type Raw = Record<string, unknown>;

/** A BROWN body has "foods"; the POS body has "items" */
export const isBrownBody = (b: unknown): b is Raw => !!b && typeof b === 'object' && Array.isArray((b as Raw).foods);

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v)).trim();

/** service: pickup, delivery, dine_in (BROWN also writes selfdinein / dinein / dine-in) */
export function serviceOf(v: unknown): 'pickup' | 'delivery' | 'dine_in' | string {
  const s = str(v).toLowerCase().replace(/[\s_-]/g, '');
  if (s === 'pickup' || s === 'takeaway') return 'pickup';
  if (s === 'delivery') return 'delivery';
  if (s === 'dinein' || s === 'selfdinein') return 'dine_in';
  return str(v);
}

/**
 * One option from modifycode / addon: a code string ("IR-0001", "1 MODIFIER 3"), or an object with the code or name
 * (modifier_code, addon_code, code, id, name, modifier_name, addon_name).
 */
function optionOf(v: unknown): string {
  if (typeof v === 'string' || typeof v === 'number') return str(v);
  if (v && typeof v === 'object') {
    const o = v as Raw;
    for (const k of ['modifier_code', 'modifiercode', 'addon_code', 'addoncode', 'code', 'id', 'name', 'modifier_name', 'addon_name']) {
      if (str(o[k])) return str(o[k]);
    }
  }
  return '';
}

/** Bad-request text from class-validator errors, with nested paths */
function messages(errs: ValidationError[], path = ''): string[] {
  return errs.flatMap((e) => {
    const here = path ? `${path}.${e.property}` : e.property;
    return [...Object.values(e.constraints ?? {}), ...messages(e.children ?? [], here)];
  });
}

/** Validates a POS-format quote body (the global pipe is skipped for this route so both formats can arrive) */
export function validateQuote<T extends object>(cls: new () => T, plain: unknown): T {
  const dto = plainToInstance(cls, plain);
  const errs = validateSync(dto, { whitelist: true, forbidNonWhitelisted: true });
  if (errs.length) throw new BadRequestException(messages(errs));
  return dto;
}

/** BROWN's body → the POS quote body. Throws 400 with the BROWN field names when something needed is missing. */
export function quoteFromBrown(b: Raw): Record<string, unknown> {
  const errs: string[] = [];
  const store = str(b.store_id ?? b.storeId ?? b.outlet_id ?? b.idoutlet);
  if (!store) errs.push('store_id is required: the BROWN outlet id (idoutlet) or its outlet number (bc_outlet_no, e.g. B015)');
  const service = serviceOf(b.service);
  if (!['pickup', 'delivery', 'dine_in'].includes(service)) errs.push(`service must be pickup, delivery or dine_in (or selfdinein), not "${str(b.service)}"`);
  const foods = (b.foods as unknown[]).filter((f) => f && typeof f === 'object') as Raw[];
  if (!foods.length) errs.push('foods: at least one item');
  if (foods.length > 50) errs.push('foods: at most 50 items');
  const items = foods.map((f, i) => {
    const qty = Number(str(f.qty ?? f.quantity));
    const sku = str(f.foodcode ?? f.food_code ?? f.item_id);
    if (!sku) errs.push(`foods[${i}].foodcode is required`);
    if (!Number.isInteger(qty) || qty < 1 || qty > 50) errs.push(`foods[${i}].qty must be a whole number from 1 to 50, not "${str(f.qty)}"`);
    const mods = [...(Array.isArray(f.modifycode) ? f.modifycode : []), ...(Array.isArray(f.addon) ? f.addon : [])].map(optionOf).filter(Boolean);
    const free = f.isfree === true || str(f.isfree).toLowerCase() === 'true' || str(f.isfree) === '1';
    return {
      sku, quantity: qty,
      ...(str(f.sizecode) && { size: str(f.sizecode) }),
      ...(mods.length && { options: mods }),
      ...(free && { payWithPoints: true }),
      ...(str(f.note) && { note: str(f.note).slice(0, 200) }),
    };
  });
  if (errs.length) throw new BadRequestException(errs);

  const card = str(b.card_number);
  const type = str(b.customer_type);
  const lat = Number(b.ilat), lng = Number(b.ilong);
  const extra = {
    ...(str(b.payment_option) && { paymentOption: str(b.payment_option).slice(0, 40) }),
    ...(str(b.table_number) && { tableNumber: str(b.table_number).slice(0, 20) }),
    ...(str(b.address_type) && { addressType: str(b.address_type).slice(0, 40) }),
    ...(str(b.address) && { address: str(b.address).slice(0, 300) }),
    ...(Number.isFinite(lat) && Number.isFinite(lng) && b.ilat !== '' && b.ilong !== '' && { lat, lng }),
    ...(str(b.zone_id) && { zoneId: str(b.zone_id).slice(0, 20) }),
    ...(str(b.source) && { source: str(b.source).slice(0, 40) }),
  };
  return {
    // A long id is BROWN's idoutlet; a short one (B015) its outlet number, the POS store code
    ...(/^\d{10,}$/.test(store) ? { outletId: store } : { storeCode: store }),
    serviceType: service,
    items,
    ...((card || type) && { customer: { ...(card && { cardNumber: card }), ...(type && { type }) } }),
    ...(str(b.coupon_n) && { couponCode: str(b.coupon_n) }),
    ...(str(b.idempotency_key) && { idempotencyKey: str(b.idempotency_key) }),
    ...(Object.keys(extra).length && { extra }),
  };
}

/** What makes two checkouts the same: store, service, cart, customer, coupon and payment (not the key itself) */
export function requestHash(dto: BrownQuoteDto, cartKey: string): string {
  const parts = {
    store: dto.storeCode?.trim().toUpperCase() || dto.outletId?.trim(), service: dto.serviceType, cart: cartKey,
    card: dto.customer?.cardNumber?.trim() || null, member: dto.customer?.memberId || null, phone: dto.customer?.phone || null,
    type: dto.customer?.type?.trim().toUpperCase() || null, coupon: dto.couponCode?.trim().toUpperCase() || null,
    pay: dto.extra?.paymentOption?.trim().toLowerCase() || null, table: dto.extra?.tableNumber || null,
  };
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** "BROWN Card" (any case or spacing) pays from the member's POS wallet card */
export const paysByCard = (paymentOption?: string | null) => !!paymentOption && /^brown\s*card$/i.test(paymentOption.trim());
