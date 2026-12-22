// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ApiLogService } from '../api-log/api-log';
import { brownConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { StoresService } from '../stores/stores.service';
import { BrownStoresDto } from './brown.dto';
import { BrownService } from './brown.service';

/** One BROWN outlet, as the POS store it becomes */
export interface BrownOutlet {
  /** idoutlet: the outlet's unique id in BROWN, saved as the store's BROWN id */
  id: string;
  /** bc_outlet_no (B015): the POS store code */
  code: string;
  name: string;
  phone: string | null;
  address: string | null;
  /** "Zone 24" from zone_id 24; null for zone_id 0 */
  zone: string | null;
  /** BROWN status 3 = open; 2 and 1 = closed */
  active: boolean;
  status: string;
}

export type RowState = 'new' | 'changed' | 'same' | 'conflict';

export interface PreviewRow extends BrownOutlet {
  state: RowState;
  /** The POS store it matches (by BROWN id, or by code when that store has no BROWN id yet) */
  store: { id: string; code: string; name: string } | null;
  /** What the sync would change on that store: field -> [now, from BROWN] */
  changes: Record<string, [unknown, unknown]>;
  /** Why the row cannot be synced */
  problem: string | null;
}

const FIELDS = ['code', 'name', 'phone', 'address', 'zone', 'isActive', 'externalId'] as const;

const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim() : '');

/** "#175 street 155,     Sangkat Tuol Tumpung 1, ... ,     _,     Cambodia" -> "#175 street 155, Sangkat Tuol Tumpung 1, ..., Cambodia" */
export function cleanAddress(v: unknown): string | null {
  const parts = text(v).split(',').map((s) => s.trim()).filter((s) => s && s !== '_');
  return parts.length ? parts.join(', ') : null;
}

/**
 * Request body, by address:
 *  - Client_API .../brownpos_stores_sync/ (the default): { dev_kid, username, datas: { data_encryption, action } }
 *  - API_V17 .../brownpos_stores_sync/ (older, flat): { dev_kid, username, data_enc, action }
 */
export function storesRequestBody(url: URL, dto: BrownStoresDto) {
  const action = dto.action?.trim() || 'C';
  const username = dto.username?.trim() ?? '';
  const enc = dto.dataEnc?.trim() ?? '';
  return /client_api/i.test(url.pathname)
    ? { dev_kid: dto.devKid, username, datas: { data_encryption: enc, action } }
    : { dev_kid: dto.devKid, username, data_enc: enc, action };
}

/** Reads a brownpos_stores_sync answer. Throws when BROWN answered with an error. */
export function parseBrownStores(body: unknown): BrownOutlet[] {
  const b = (body ?? {}) as Record<string, any>;
  if (b.code !== undefined && String(b.code) !== '100') {
    throw new UnprocessableEntityException(`BROWN answered code ${b.code}: ${text(b.Message_EN) || text(b.message) || [text(b.name), text(b.description)].filter(Boolean).join(' ') || 'no message'}`);
  }
  const items = Array.isArray(b.result?.items) ? b.result.items : Array.isArray(b.result) ? b.result : Array.isArray(b.items) ? b.items : null;
  if (!items) throw new UnprocessableEntityException('The BROWN answer has no store list (result.items)');
  const out: BrownOutlet[] = [];
  for (const it of items as Record<string, unknown>[]) {
    const id = text(it?.idoutlet);
    if (!id) continue;
    const zone = text(it.zone_id);
    out.push({
      id,
      code: text(it.bc_outlet_no).toUpperCase().replace(/[^A-Z0-9]/g, ''),
      name: text(it.name).slice(0, 150),
      phone: text(it.phone).slice(0, 30) || null,
      address: cleanAddress(it.address),
      zone: zone && zone !== '0' ? `Zone ${zone}`.slice(0, 80) : null,
      active: text(it.status) === '3',
      status: text(it.status),
    });
  }
  return out;
}

@Injectable()
export class BrownStoresService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly brown: BrownService,
    private readonly stores: StoresService,
    private readonly apiLog: ApiLogService,
  ) {}

  /** The BROWN store list: from the BROWN API, or the pasted answer */
  async fetch(dto: BrownStoresDto): Promise<BrownOutlet[]> {
    if (dto.response) return parseBrownStores(dto.response);
    const url = this.brown.checkUrl(dto.apiUrl?.trim() || brownConfig.storesUrl);
    let res: Response;
    let body: string;
    try {
      ({ res, text: body } = await this.apiLog.fetchOut(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(storesRequestBody(url, dto)),
        signal: AbortSignal.timeout(brownConfig.timeoutMs),
      }, 'Store sync'));
    } catch (e) {
      const why = (e as Error).name === 'TimeoutError' ? 'no answer in time' : ((e as any).cause?.code ?? (e as Error).message);
      throw new UnprocessableEntityException(`Cannot reach the BROWN API (${url.host}): ${why}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new UnprocessableEntityException(`The BROWN API answered ${res.status} but not with JSON: ${body.slice(0, 160)}`);
    }
    return parseBrownStores(json);
  }

  /** What a sync would do for each BROWN outlet. Changes nothing. */
  async preview(dto: BrownStoresDto) {
    const outlets = await this.fetch(dto);
    return { rows: await this.plan(outlets), total: outlets.length };
  }

  async plan(outlets: BrownOutlet[]): Promise<PreviewRow[]> {
    const stores = await this.prisma.store.findMany({ select: { id: true, code: true, name: true, phone: true, address: true, zone: true, isActive: true, externalId: true } });
    const byExt = new Map(stores.filter((s) => s.externalId).map((s) => [s.externalId!, s]));
    const byCode = new Map(stores.map((s) => [s.code, s]));
    const codeCount = new Map<string, number>();
    for (const o of outlets) codeCount.set(o.code, (codeCount.get(o.code) ?? 0) + 1);
    const idCount = new Map<string, number>();
    for (const o of outlets) idCount.set(o.id, (idCount.get(o.id) ?? 0) + 1);

    return outlets.map((o) => {
      const sameCode = byCode.get(o.code);
      const store = byExt.get(o.id) ?? (sameCode && !sameCode.externalId ? sameCode : undefined);
      let problem: string | null = null;
      if (o.id.length > 50) problem = 'BROWN id is longer than 50 characters';
      else if (!/^[A-Z0-9]{2,20}$/.test(o.code)) problem = 'No usable code (bc_outlet_no must be 2-20 letters or digits)';
      else if (!o.name) problem = 'No name';
      else if ((idCount.get(o.id) ?? 0) > 1) problem = `BROWN id ${o.id} is in the list twice`;
      else if ((codeCount.get(o.code) ?? 0) > 1) problem = `Code ${o.code} is used by more than one BROWN outlet`;
      else if (sameCode && sameCode.id !== store?.id) problem = `Code ${o.code} already belongs to POS store ${sameCode.name}`;

      const want = { code: o.code, name: o.name, phone: o.phone, address: o.address, zone: o.zone, isActive: o.active, externalId: o.id };
      const changes: Record<string, [unknown, unknown]> = {};
      if (store) for (const f of FIELDS) if ((store[f] ?? null) !== (want[f] ?? null)) changes[f] = [store[f] ?? null, want[f] ?? null];
      const state: RowState = problem ? 'conflict' : !store ? 'new' : Object.keys(changes).length ? 'changed' : 'same';
      return { ...o, state, store: store ? { id: store.id, code: store.code, name: store.name } : null, changes, problem };
    });
  }

  /** Creates or updates the ticked outlets. Rows with a problem, or with nothing to change, are skipped. */
  async sync(dto: BrownStoresDto, ids: string[]) {
    const rows = await this.plan(await this.fetch(dto));
    const wanted = new Set(ids);
    const created: string[] = [];
    const updated: string[] = [];
    const skipped: { id: string; code: string; reason: string }[] = [];
    for (const r of rows.filter((x) => wanted.has(x.id))) {
      if (r.state === 'conflict') { skipped.push({ id: r.id, code: r.code, reason: r.problem! }); continue; }
      if (r.state === 'same') continue;
      const data = { code: r.code, name: r.name, phone: r.phone, address: r.address, zone: r.zone, isActive: r.active, externalId: r.id };
      try {
        if (r.state === 'new') {
          await this.stores.create(data as any);
          created.push(r.code);
        } else {
          await this.prisma.store.update({ where: { id: r.store!.id }, data });
          updated.push(r.code);
        }
      } catch (e) {
        const reason = e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' ? 'Code or BROWN id already used by another store' : (e as Error).message;
        skipped.push({ id: r.id, code: r.code, reason });
      }
    }
    for (const id of wanted) if (!rows.some((r) => r.id === id)) skipped.push({ id, code: '', reason: 'Not in the BROWN list any more' });
    return { created, updated, skipped };
  }
}
