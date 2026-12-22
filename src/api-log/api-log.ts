// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// Developer API log (Integrations → API log): every BROWN call with its request body and answer.
//  - IN:  BROWN's server calling the POS with its API key (/brown/quote, /brown/orders, member QR claim...)
//  - OUT: the POS calling BROWN's API (menu sync, store sync)
// Secrets are never stored: API keys, BROWN sign-in fields, PINs and passwords become "***", card numbers keep
// their last 4 digits. Rows are kept API_LOG_DAYS days. Only super admins can read them.
import {
  CallHandler, Controller, ExecutionContext, Get, Global, HttpException, Injectable, Logger, Module, NestInterceptor, NotFoundException,
  Param, ParseIntPipe, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma, Role } from '@prisma/client';
import { randomInt } from 'node:crypto';
import { Observable, tap } from 'rxjs';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentPrincipal, Roles } from '../common/decorators';
import { dateFilter, DateRangeQueryDto } from '../common/date-range';
import { pageArgs, toPage } from '../common/pagination';
import { Principal } from '../common/principal';
import { PrismaService } from '../prisma/prisma.service';

/** API log rows are deleted after this many days */
export const API_LOG_DAYS = 30;
/** Bodies bigger than this are kept as the first part of their text only (a full BROWN menu is huge) */
const MAX_BODY_CHARS = 64_000;

const SECRET_KEYS = new Set([
  'dev_kid', 'devkid', 'username', 'user_access_token', 'access_token', 'accesstoken', 'data_enc', 'data_encryption', 'dataenc',
  'password', 'pin', 'apikey', 'api_key', 'x-api-key', 'authorization', 'token', 'secret', 'serialnumber', 'serial_number',
]);
const CARD_KEYS = new Set(['card_number', 'cardnumber', 'card', 'ic_member_card']);

/** A copy of the value with secrets hidden: keys are matched without case */
export function scrub(v: unknown, depth = 0): unknown {
  if (depth > 12) return '…';
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
  if (!v || typeof v !== 'object') return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const key = k.toLowerCase();
    if (SECRET_KEYS.has(key)) out[k] = x === '' || x == null ? x : '***';
    else if (CARD_KEYS.has(key) && typeof x === 'string' && x.length > 4) out[k] = `****${x.slice(-4)}`;
    else out[k] = scrub(x, depth + 1);
  }
  return out;
}

/** Scrubbed body as JSON for the database; very large bodies are cut */
function bodyJson(v: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (v === undefined || v === null || v === '') return Prisma.DbNull;
  let val: unknown = v;
  if (typeof v === 'string') {
    try { val = JSON.parse(v); } catch { val = { text: v }; }
  }
  const clean = scrub(val);
  const text = JSON.stringify(clean) ?? '';
  if (text.length <= MAX_BODY_CHARS) return clean as Prisma.InputJsonValue;
  return { truncated: true, size: text.length, start: text.slice(0, MAX_BODY_CHARS) };
}

const orderNoIn = (...xs: unknown[]): string | null => {
  for (const x of xs) {
    const o = x && typeof x === 'object' ? (x as Record<string, unknown>) : null;
    const n = o?.orderNo ?? o?.order_no;
    if (typeof n === 'string' && n.length <= 40) return n;
  }
  return null;
};

export interface ApiLogEntry {
  direction: 'IN' | 'OUT';
  method: string;
  path: string;
  status: number;
  durationMs: number;
  caller?: string | null;
  request?: unknown;
  response?: unknown;
  error?: string | null;
}

@Injectable()
export class ApiLogService {
  private readonly log = new Logger('ApiLog');
  constructor(private readonly prisma: PrismaService) {}

  /** Saves one call. Never throws and never slows the caller: it runs after the answer. */
  record(e: ApiLogEntry): void {
    const storeCode = (() => {
      const r = e.response as Record<string, any> | undefined;
      const c = r?.store?.code ?? r?.storeCode;
      return typeof c === 'string' ? c.slice(0, 20) : null;
    })();
    this.prisma.apiLog
      .create({
        data: {
          direction: e.direction,
          method: e.method.slice(0, 8),
          path: e.path.slice(0, 300),
          status: e.status,
          durationMs: Math.max(0, Math.round(e.durationMs)),
          caller: e.caller?.slice(0, 100) ?? null,
          storeCode,
          orderNo: /\/brown\/orders\/([^/?]{1,40})/.exec(e.path)?.[1] ?? orderNoIn(e.request, e.response),
          requestBody: bodyJson(e.request),
          responseBody: bodyJson(e.response),
          error: e.error?.slice(0, 500) ?? null,
        },
      })
      .then(() => {
        // Now and then, drop rows older than API_LOG_DAYS
        if (randomInt(500) === 0) {
          return this.prisma.apiLog.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - API_LOG_DAYS * 86_400_000) } } });
        }
      })
      .catch((err) => this.log.warn(`API log not saved: ${(err as Error).message}`));
  }

  /**
   * fetch() to BROWN's API with an OUT log row. Same answer and errors as fetch; the body is read once and
   * handed back as text, so callers use `text` instead of res.text().
   */
  async fetchOut(url: URL, init: RequestInit & { body: string }, caller?: string | null): Promise<{ res: Response; text: string }> {
    const start = Date.now();
    const path = `${url.origin}${url.pathname}`;
    try {
      const res = await fetch(url, init);
      const text = await res.text();
      this.record({ direction: 'OUT', method: init.method ?? 'GET', path, status: res.status, durationMs: Date.now() - start, caller, request: init.body, response: text });
      return { res, text };
    } catch (e) {
      const why = (e as Error).name === 'TimeoutError' ? 'no answer in time' : ((e as any).cause?.code ?? (e as Error).message);
      this.record({ direction: 'OUT', method: init.method ?? 'GET', path, status: 0, durationMs: Date.now() - start, caller, request: init.body, error: why });
      throw e;
    }
  }
}

/** Logs BROWN's calls into the POS made with an API key (people using the admin are not logged here) */
@Injectable()
export class ApiLogInterceptor implements NestInterceptor {
  constructor(private readonly apiLog: ApiLogService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest();
    const res = ctx.switchToHttp().getResponse();
    const p: Principal | undefined = req.principal;
    if (p?.kind !== 'api_key') return next.handle();
    const start = Date.now();
    const base = { direction: 'IN' as const, method: req.method, path: String(req.originalUrl ?? req.url).split('?')[0], caller: p.name, request: req.body };
    return next.handle().pipe(
      tap({
        next: (body) => this.apiLog.record({ ...base, status: res.statusCode ?? 200, durationMs: Date.now() - start, response: body }),
        error: (err) => {
          const status = err instanceof HttpException ? err.getStatus() : 500;
          const response = err instanceof HttpException ? err.getResponse() : { message: 'Internal server error' };
          this.apiLog.record({ ...base, status, durationMs: Date.now() - start, response, error: (err as Error)?.message ?? null });
        },
      }),
    );
  }
}

export class ApiLogQueryDto extends DateRangeQueryDto {
  /** IN = BROWN calling the POS, OUT = the POS calling BROWN */
  @IsOptional() @IsIn(['IN', 'OUT'])
  direction?: 'IN' | 'OUT';

  /** ok = 2xx, error = anything else (including no answer) */
  @IsOptional() @IsIn(['ok', 'error'])
  result?: 'ok' | 'error';

  /** Part of the path, e.g. quote, orders, member-links */
  @IsOptional() @IsString() @MaxLength(100)
  path?: string;

  /** An order number (BRN-…) */
  @IsOptional() @IsString() @MaxLength(40)
  search?: string;
}

const LIST_SELECT = {
  id: true, createdAt: true, direction: true, method: true, path: true, status: true, durationMs: true,
  caller: true, storeCode: true, orderNo: true, error: true,
} satisfies Prisma.ApiLogSelect;

@ApiTags('API log')
@ApiBearerAuth()
@Controller('api-logs')
export class ApiLogController {
  constructor(private readonly prisma: PrismaService) {}

  /** Newest first, without the bodies */
  @Roles(Role.SUPER_ADMIN)
  @Get()
  async list(@CurrentPrincipal() _p: Principal, @Query() q: ApiLogQueryDto) {
    const where: Prisma.ApiLogWhereInput = {
      direction: q.direction,
      createdAt: dateFilter(q.from, q.to),
      ...(q.path?.trim() && { path: { contains: q.path.trim(), mode: 'insensitive' } }),
      ...(q.search?.trim() && { orderNo: { contains: q.search.trim(), mode: 'insensitive' } }),
      ...(q.result === 'ok' && { status: { gte: 200, lt: 300 } }),
      ...(q.result === 'error' && { OR: [{ status: { lt: 200 } }, { status: { gte: 300 } }] }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.apiLog.findMany({ where, orderBy: { id: 'desc' }, select: LIST_SELECT, ...pageArgs(q) }),
      this.prisma.apiLog.count({ where }),
    ]);
    return { ...toPage(rows.map((r) => ({ ...r, id: r.id.toString() })), total, q), keptDays: API_LOG_DAYS };
  }

  /** One call with its request body and answer */
  @Roles(Role.SUPER_ADMIN)
  @Get(':id')
  async get(@Param('id', ParseIntPipe) id: number) {
    const r = await this.prisma.apiLog.findUnique({ where: { id: BigInt(id) } });
    if (!r) throw new NotFoundException('No such API log row');
    return { ...r, id: r.id.toString() };
  }
}

@Global()
@Module({ controllers: [ApiLogController], providers: [ApiLogService, ApiLogInterceptor], exports: [ApiLogService, ApiLogInterceptor] })
export class ApiLogModule {}
