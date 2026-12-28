// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * The LOK Print app and its print jobs.
 *
 * - A manager makes a 6-digit code on the Printers page; the app on a store PC trades it for its own key, linked to
 *   that store. The app signs in with `Authorization: Bearer lp_...`; only the key's hash is kept.
 * - The POS (or a manager's Test print) adds jobs; the server picks the printer from the Printers page. The app
 *   collects the store's jobs (long-poll), prints them by IP and reports printed / failed, plus whether each
 *   printer can be reached.
 * - A failed slip is offered again after 5 s, and a job the app took but did not answer within 2 minutes is offered
 *   again; after 3 tries it is marked failed.
 */
import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Injectable, NotFoundException, Optional, Param, ParseUUIDPipe, Patch, Post, Query, Req, UnauthorizedException } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PrintJobKind, PrintJobStatus, Prisma, Role } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsEnum, IsOptional, IsString, IsUUID, Length, Matches, ValidateNested } from 'class-validator';
import { createHash, randomBytes, randomInt } from 'crypto';
import { EventEmitter } from 'events';
import { AuditService } from '../audit/audit.module';
import { CurrentPrincipal, Public, Roles } from '../common/decorators';
import { assertStoreAccess, Principal } from '../common/principal';
import { RedisBus } from '../common/redis';
import { PrismaService } from '../prisma/prisma.service';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
/** The app checks in at least every 30 s; after 90 s without news it shows as offline */
export const ONLINE_MS = 90_000;
const RESEND_MS = 120_000;
const MAX_TRIES = 3;
/** A failed slip waits this long before the next try (paper being changed, printer waking up) */
const RETRY_MS = 5_000;
const KEEP_DAYS = 7;
const MAX_IMAGE = 1_500_000;

/** Wakes a waiting print app as soon as its store gets a job, also when the job was added on another API copy */
@Injectable()
export class PrintQueue {
  private readonly bus = new EventEmitter().setMaxListeners(0);
  constructor(@Optional() private readonly redis?: RedisBus) {
    this.redis?.on('print:wake', (storeId) => this.bus.emit(storeId));
  }
  notify(storeId: string) {
    this.bus.emit(storeId);
    this.redis?.publish('print:wake', storeId);
  }
  wait(storeId: string, ms: number) {
    return new Promise<void>((resolve) => {
      const done = () => { clearTimeout(t); this.bus.off(storeId, done); resolve(); };
      const t = setTimeout(done, ms);
      this.bus.once(storeId, done);
    });
  }
}

// ── DTOs
export class PairCodeDto {
  @IsUUID() storeId: string;
}
export class PairDto {
  @Matches(/^\d{6}$/, { message: 'The code is 6 digits' }) code: string;
  @Transform(trim) @IsString() @Length(1, 80) name: string;
  @IsOptional() @IsString() @Length(0, 30) version?: string;
  @IsOptional() @IsString() @Length(0, 60) os?: string;
}
export class PrinterStatusDto {
  @IsUUID() id: string;
  @IsBoolean() reachable: boolean;
  @IsOptional() @IsString() @Length(0, 200) error?: string;
}
export class AgentStatusDto {
  @IsOptional() @IsString() @Length(0, 30) version?: string;
  @IsOptional() @IsString() @Length(0, 60) os?: string;
  @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => PrinterStatusDto)
  printers: PrinterStatusDto[];
}
class AgentPrinterDto {
  /** A receipt printer of the same store; null = the store's first receipt printer */
  @IsOptional() @IsUUID() receiptPrinterId?: string | null;
}

export class JobResultDto {
  @IsBoolean() ok: boolean;
  @IsOptional() @IsString() @Length(0, 200) error?: string;
}
export class NewJobDto {
  @IsUUID() storeId: string;
  @IsEnum(PrintJobKind) kind: PrintJobKind;
  /** The slip as a black-and-white PNG, base64 (no data: prefix) */
  @IsString() @Length(20, Math.ceil(MAX_IMAGE * 4 / 3) + 4) image: string;
  /** A chosen printer; otherwise the store's receipt printer (receipts, copies, reports) or kitchen printers */
  @IsOptional() @IsUUID() printerId?: string;
  /** The print app on the till's PC: receipts go to that PC's cashier printer (set on the Printers page) */
  @IsOptional() @IsUUID() agentId?: string;
  /** Kitchen tickets: the station (from the store's kitchen stations) */
  @IsOptional() @IsString() @Length(1, 40) stationId?: string;
  /** A cash sale: the receipt printer opens its cash drawer if it is set to */
  @IsOptional() @IsBoolean() openDrawer?: boolean;
  /** Same key twice = one job (a retry after a network error) */
  @IsOptional() @IsString() @Length(1, 60) @Matches(/^[A-Za-z0-9:_-]+$/) clientKey?: string;
  @IsOptional() @Transform(trim) @IsString() @Length(0, 120) title?: string;
}

const JOB_LIST = {
  id: true, storeId: true, printerId: true, kind: true, status: true, title: true, copies: true, openDrawer: true,
  attempts: true, error: true, createdAt: true, sentAt: true, doneAt: true, printer: { select: { name: true, host: true, port: true } },
} satisfies Prisma.PrintJobSelect;

/** Admin and POS side: pairing codes, the store's print apps, test prints, jobs */
@ApiTags('Printers')
@ApiBearerAuth()
@Controller('printers')
export class PrintJobsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly queue: PrintQueue,
  ) {}

  /** A 6-digit code to type into the print app on the store PC (15 minutes, one use) */
  @Roles(Role.STORE_MANAGER)
  @Post('pair-code')
  async pairCode(@CurrentPrincipal() p: Principal, @Body() dto: PairCodeDto) {
    assertStoreAccess(p, dto.storeId);
    const store = await this.prisma.store.findUnique({ where: { id: dto.storeId }, select: { code: true } });
    if (!store) throw new BadRequestException('Store not found');
    await this.prisma.printPairCode.deleteMany({ where: { OR: [{ expiresAt: { lt: new Date() } }, { storeId: dto.storeId, usedAt: null }] } });
    const expiresAt = new Date(Date.now() + 15 * 60_000);
    for (let i = 0; i < 5; i++) {
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      try {
        await this.prisma.printPairCode.create({ data: { code, storeId: dto.storeId, createdBy: (p.kind === 'user' ? p.id : null), expiresAt } });
        return { code, expiresAt, storeCode: store.code };
      } catch (e) {
        if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
      }
    }
    throw new ConflictException('Try again');
  }

  /** The print apps of a store (or of every store the caller can open), with online / offline */
  @Roles(Role.STORE_MANAGER)
  @Get('agents')
  async agents(@CurrentPrincipal() p: Principal, @Query('storeId') storeId?: string) {
    if (storeId) assertStoreAccess(p, storeId);
    const rows = await this.prisma.printAgent.findMany({
      where: storeId ? { storeId } : p.storeIds === 'ALL' ? {} : { storeId: { in: p.storeIds } },
      orderBy: [{ storeId: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, storeId: true, name: true, version: true, os: true, lastSeenAt: true, lastIp: true, createdAt: true, receiptPrinterId: true },
    });
    return rows.map((a) => ({ ...a, online: !!a.lastSeenAt && Date.now() - a.lastSeenAt.getTime() < ONLINE_MS }));
  }

  /** Sets the cashier printer of the till on this print app's PC (null = the store's first receipt printer) */
  @Roles(Role.STORE_MANAGER)
  @Patch('agents/:id')
  async setAgent(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AgentPrinterDto) {
    const a = await this.prisma.printAgent.findUnique({ where: { id }, select: { storeId: true, name: true, store: { select: { code: true } } } });
    if (!a) throw new NotFoundException('Print app not found');
    assertStoreAccess(p, a.storeId);
    let printerName = "the store's first receipt printer";
    if (dto.receiptPrinterId) {
      const pr = await this.prisma.printer.findFirst({ where: { id: dto.receiptPrinterId, storeId: a.storeId }, select: { name: true, receipts: true } });
      if (!pr) throw new BadRequestException('That printer is not in this store');
      if (!pr.receipts) throw new BadRequestException(`"${pr.name}" does not print receipts: tick Receipts on it first`);
      printerName = pr.name;
    }
    const row = await this.prisma.printAgent.update({ where: { id }, data: { receiptPrinterId: dto.receiptPrinterId ?? null }, select: { id: true, receiptPrinterId: true } });
    this.audit.add(p, { action: 'PRINT_APP_CHANGED', storeId: a.storeId, entityType: 'print_agent', entityId: id, summary: `Till on "${a.name}" (${a.store.code}) prints receipts on ${printerName}` });
    return row;
  }

  /** For the till: which print app (PC) it runs on and that PC's cashier printer. Any signed-in user of the store. */
  @Get('agents/:id/till')
  async tillAgent(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    const a = await this.prisma.printAgent.findUnique({ where: { id }, select: { id: true, storeId: true, name: true, receiptPrinter: { select: { id: true, name: true, isActive: true, receipts: true } } } });
    if (!a) throw new NotFoundException('Print app not found');
    assertStoreAccess(p, a.storeId);
    const pr = a.receiptPrinter && a.receiptPrinter.isActive && a.receiptPrinter.receipts ? { id: a.receiptPrinter.id, name: a.receiptPrinter.name } : null;
    return { id: a.id, storeId: a.storeId, name: a.name, receiptPrinter: pr };
  }

  /** Unlinks a print app: its key stops working at once */
  @Roles(Role.STORE_MANAGER)
  @Delete('agents/:id')
  async removeAgent(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    const a = await this.prisma.printAgent.findUnique({ where: { id }, select: { storeId: true, name: true, store: { select: { code: true } } } });
    if (!a) throw new NotFoundException('Print app not found');
    assertStoreAccess(p, a.storeId);
    await this.prisma.printAgent.delete({ where: { id } });
    this.audit.add(p, { action: 'PRINT_APP_REMOVED', storeId: a.storeId, entityType: 'print_agent', entityId: id, summary: `Print app "${a.name}" unlinked from ${a.store.code}` });
    return { deleted: true };
  }

  /** A test page on one printer (the print app writes it) */
  @Roles(Role.STORE_MANAGER)
  @Post(':id/test')
  async test(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    const pr = await this.prisma.printer.findUnique({ where: { id }, select: { id: true, storeId: true, name: true, isActive: true } });
    if (!pr) throw new NotFoundException('Printer not found');
    assertStoreAccess(p, pr.storeId);
    if (!pr.isActive) throw new BadRequestException('Switch the printer on first');
    const job = await this.prisma.printJob.create({ data: { storeId: pr.storeId, printerId: pr.id, kind: PrintJobKind.TEST, title: `Test print: ${pr.name}`, createdBy: (p.kind === 'user' ? p.id : null) }, select: JOB_LIST });
    this.queue.notify(pr.storeId);
    return { ...job, agentOnline: await this.agentOnline(pr.storeId) };
  }

  /** Adds a slip from the POS. Returns the jobs made (one per printer); 409 when the store has no printer for it */
  @Post('jobs')
  async add(@CurrentPrincipal() p: Principal, @Body() dto: NewJobDto) {
    assertStoreAccess(p, dto.storeId);
    if (dto.kind === PrintJobKind.TEST) throw new BadRequestException('Use the Test print button');
    const image = Buffer.from(dto.image, 'base64');
    if (image.length > MAX_IMAGE || image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new BadRequestException('The slip must be a PNG picture under 1.5 MB');
    if (dto.clientKey) {
      const old = await this.prisma.printJob.findMany({ where: { clientKey: { startsWith: `${dto.clientKey}#` }, storeId: dto.storeId }, select: JOB_LIST });
      if (old.length) return { jobs: old, agentOnline: await this.agentOnline(dto.storeId), repeated: true };
    }
    const printers = await this.targets(dto);
    if (!printers.length) throw new ConflictException(dto.kind === PrintJobKind.KITCHEN ? 'This store has no kitchen printer for this ticket' : 'This store has no receipt printer switched on');
    const jobs = await this.prisma.$transaction(printers.map((pr, i) => this.prisma.printJob.create({
      data: {
        storeId: dto.storeId, printerId: pr.id, kind: dto.kind, image, title: dto.title ?? null, copies: pr.copies,
        openDrawer: !!dto.openDrawer && pr.openDrawer && dto.kind === PrintJobKind.RECEIPT,
        clientKey: dto.clientKey ? `${dto.clientKey}#${i}` : null, createdBy: (p.kind === 'user' ? p.id : null),
      },
      select: JOB_LIST,
    })));
    this.queue.notify(dto.storeId);
    return { jobs, agentOnline: await this.agentOnline(dto.storeId) };
  }

  /** Recent jobs of a store (no pictures), newest first */
  @Roles(Role.STORE_MANAGER)
  @Get('jobs')
  async jobs(@CurrentPrincipal() p: Principal, @Query('storeId') storeId: string, @Query('limit') limit?: string) {
    if (!storeId || !/^[0-9a-f-]{36}$/i.test(storeId)) throw new BadRequestException('storeId is required');
    assertStoreAccess(p, storeId);
    return this.prisma.printJob.findMany({ where: { storeId }, orderBy: { createdAt: 'desc' }, take: Math.min(Math.max(Number(limit) || 50, 1), 200), select: JOB_LIST });
  }

  /** A job's state, for the POS to see whether its slip printed */
  @Get('jobs/:id')
  async job(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    const j = await this.prisma.printJob.findUnique({ where: { id }, select: JOB_LIST });
    if (!j) throw new NotFoundException('Print job not found');
    assertStoreAccess(p, j.storeId);
    return j;
  }

  /** Prints a finished or failed slip again (a new job with the same picture) */
  @Roles(Role.STORE_MANAGER)
  @Post('jobs/:id/reprint')
  async reprint(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    const j = await this.prisma.printJob.findUnique({ where: { id } });
    if (!j) throw new NotFoundException('Print job not found');
    assertStoreAccess(p, j.storeId);
    const copy = await this.prisma.printJob.create({
      data: { storeId: j.storeId, printerId: j.printerId, kind: j.kind, image: j.image, title: j.title, copies: j.kind === PrintJobKind.TEST ? 1 : j.copies, openDrawer: false, createdBy: (p.kind === 'user' ? p.id : null) },
      select: JOB_LIST,
    });
    this.queue.notify(j.storeId);
    return copy;
  }

  private async targets(dto: NewJobDto) {
    const where: Prisma.PrinterWhereInput = { storeId: dto.storeId, isActive: true };
    if (dto.printerId) {
      const pr = await this.prisma.printer.findFirst({ where: { ...where, id: dto.printerId } });
      if (!pr) throw new BadRequestException('That printer is not in this store or is switched off');
      return [pr];
    }
    if (dto.kind === PrintJobKind.KITCHEN) {
      const all = await this.prisma.printer.findMany({ where: { ...where, kitchen: true }, orderBy: { name: 'asc' } });
      return all.filter((pr) => !pr.stationIds.length || (!!dto.stationId && pr.stationIds.includes(dto.stationId)));
    }
    // receipts, copies and reports: the cashier printer of the till's PC, else the store's first receipt printer
    if (dto.agentId) {
      const a = await this.prisma.printAgent.findFirst({ where: { id: dto.agentId, storeId: dto.storeId }, select: { receiptPrinter: true } });
      const pr = a?.receiptPrinter;
      if (pr && pr.isActive && pr.receipts) return [pr];
    }
    const first = await this.prisma.printer.findFirst({ where: { ...where, receipts: true }, orderBy: { name: 'asc' } });
    return first ? [first] : [];
  }

  private async agentOnline(storeId: string) {
    return !!(await this.prisma.printAgent.findFirst({ where: { storeId, lastSeenAt: { gte: new Date(Date.now() - ONLINE_MS) } }, select: { id: true } }));
  }
}

/** The print app's side. Public routes: the app signs in with its own key, checked here. */
@ApiTags('Print app')
@Controller('print-agent')
export class PrintAgentController {
  private lastPrune = 0;
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly queue: PrintQueue,
  ) {}

  /** Trades a 6-digit code for the app's key (shown once; the app keeps it) */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('pair')
  async pair(@Body() dto: PairDto, @Req() req: { ip?: string }) {
    const key = 'lp_' + randomBytes(30).toString('base64url');
    const agent = await this.prisma.$transaction(async (tx) => {
      const pc = await tx.printPairCode.findUnique({ where: { code: dto.code }, include: { store: { select: { id: true, code: true, name: true } } } });
      if (!pc || pc.usedAt || pc.expiresAt < new Date()) throw new UnauthorizedException('This code is wrong or has expired. Make a new one on the Printers page.');
      const used = await tx.printPairCode.updateMany({ where: { code: dto.code, usedAt: null }, data: { usedAt: new Date() } });
      if (!used.count) throw new UnauthorizedException('This code was already used');
      const a = await tx.printAgent.create({ data: { storeId: pc.storeId, name: dto.name, keyHash: sha256(key), version: dto.version ?? null, os: dto.os ?? null, lastSeenAt: new Date(), lastIp: req.ip ?? null } });
      return { a, store: pc.store, by: pc.createdBy };
    });
    this.audit.add(null, { action: 'PRINT_APP_LINKED', storeId: agent.store.id, entityType: 'print_agent', entityId: agent.a.id, summary: `Print app "${dto.name}" linked to ${agent.store.code} with a code` });
    return { agentId: agent.a.id, key, store: agent.store };
  }

  /** The store and its printers (the app prints only to these) */
  @Public()
  @Get('config')
  async config(@Req() req: AgentReq) {
    const a = await this.agent(req);
    const [store, printers] = await Promise.all([
      this.prisma.store.findUnique({ where: { id: a.storeId }, select: { id: true, code: true, name: true } }),
      this.prisma.printer.findMany({ where: { storeId: a.storeId }, orderBy: { name: 'asc' }, select: { id: true, name: true, host: true, port: true, paperWidth: true, receipts: true, kitchen: true, openDrawer: true, copies: true, isActive: true } }),
    ]);
    return { agentId: a.id, name: a.name, store, printers };
  }

  /** Reports the app's version and whether each printer can be reached */
  @Public()
  @Post('status')
  async status(@Req() req: AgentReq, @Body() dto: AgentStatusDto) {
    const a = await this.agent(req, { version: dto.version, os: dto.os });
    const now = new Date();
    for (const s of dto.printers) {
      await this.prisma.printer.updateMany({ where: { id: s.id, storeId: a.storeId }, data: { reachable: s.reachable, lastCheckAt: now, lastError: s.reachable ? null : (s.error || 'Cannot reach the printer').slice(0, 200) } });
    }
    return { ok: true };
  }

  /** Waits up to `wait` seconds (max 25) for jobs, then hands them over (with their pictures) */
  @Public()
  @Get('jobs')
  async jobs(@Req() req: AgentReq, @Query('wait') wait?: string) {
    const a = await this.agent(req);
    await this.prune();
    const until = Date.now() + Math.min(Math.max(Number(wait) || 0, 0), 25) * 1000;
    for (;;) {
      const jobs = await this.take(a.storeId);
      if (jobs.length || Date.now() >= until) return jobs.map((j) => ({ ...j, image: j.image ? Buffer.from(j.image).toString('base64') : null }));
      await this.queue.wait(a.storeId, Math.min(5_000, until - Date.now()));
    }
  }

  /** Printed or failed. A failure is offered again until it has been tried 3 times */
  @Public()
  @Post('jobs/:id/result')
  async result(@Req() req: AgentReq, @Param('id', ParseUUIDPipe) id: string, @Body() dto: JobResultDto) {
    const a = await this.agent(req);
    const j = await this.prisma.printJob.findUnique({ where: { id }, select: { storeId: true, printerId: true, attempts: true, status: true } });
    if (!j || j.storeId !== a.storeId) throw new NotFoundException('Print job not found');
    if (j.status === PrintJobStatus.PRINTED) return { ok: true };
    const now = new Date();
    if (dto.ok) {
      await this.prisma.$transaction([
        this.prisma.printJob.update({ where: { id }, data: { status: PrintJobStatus.PRINTED, doneAt: now, error: null } }),
        this.prisma.printer.update({ where: { id: j.printerId }, data: { lastPrintAt: now, reachable: true, lastCheckAt: now, lastError: null } }),
      ]);
    } else {
      const error = (dto.error || 'Print failed').slice(0, 200);
      const again = j.attempts < MAX_TRIES;
      await this.prisma.$transaction([
        this.prisma.printJob.update({ where: { id }, data: again ? { status: PrintJobStatus.QUEUED, error } : { status: PrintJobStatus.FAILED, error, doneAt: now } }),
        this.prisma.printer.update({ where: { id: j.printerId }, data: { lastError: error, lastCheckAt: now } }),
      ]);
      if (again) setTimeout(() => this.queue.notify(a.storeId), RETRY_MS + 200);
    }
    return { ok: true };
  }

  /** The app's key from `Authorization: Bearer lp_...`; also notes that the app is alive */
  private async agent(req: AgentReq, extra?: { version?: string; os?: string }) {
    const [type, key] = (req.headers?.authorization ?? '').split(' ');
    if (type !== 'Bearer' || !key?.startsWith('lp_')) throw new UnauthorizedException('Print app key missing');
    const a = await this.prisma.printAgent.findUnique({ where: { keyHash: sha256(key) }, select: { id: true, storeId: true, name: true, store: { select: { isActive: true } } } });
    if (!a) throw new UnauthorizedException('This print app is not linked any more. Link it again with a new code.');
    if (!a.store.isActive) throw new ForbiddenException('This store is closed');
    await this.prisma.printAgent.update({ where: { id: a.id }, data: { lastSeenAt: new Date(), lastIp: req.ip ?? null, ...(extra?.version && { version: extra.version }), ...(extra?.os && { os: extra.os }) } });
    return a;
  }

  /**
   * Hands over the store's waiting jobs (and jobs taken but not answered in time). A store can run several print apps
   * (one per counter PC): each job is claimed by exactly one of them, so a slip never prints twice.
   */
  private async take(storeId: string) {
    const stale = new Date(Date.now() - RESEND_MS);
    const retryAfter = new Date(Date.now() - RETRY_MS);
    await this.prisma.printJob.updateMany({ where: { storeId, status: PrintJobStatus.SENT, sentAt: { lt: stale }, attempts: { gte: MAX_TRIES } }, data: { status: PrintJobStatus.FAILED, error: 'The print app did not answer', doneAt: new Date() } });
    const rows = await this.prisma.printJob.findMany({
      where: {
        storeId, printer: { isActive: true },
        OR: [
          { status: PrintJobStatus.QUEUED, attempts: 0 },
          { status: PrintJobStatus.QUEUED, sentAt: { lt: retryAfter } }, // a failed try, after the pause
          { status: PrintJobStatus.SENT, sentAt: { lt: stale } },
        ],
      },
      orderBy: { createdAt: 'asc' }, take: 20,
      select: { id: true, printerId: true, kind: true, title: true, copies: true, openDrawer: true, image: true, createdAt: true, status: true, attempts: true },
    });
    // claim each job only if nobody changed it since it was read: another print app that got there first wins
    const mine = [];
    for (const { status, attempts, ...r } of rows) {
      const got = await this.prisma.printJob.updateMany({ where: { id: r.id, status, attempts }, data: { status: PrintJobStatus.SENT, sentAt: new Date(), attempts: { increment: 1 } } });
      if (got.count) mine.push(r);
    }
    return mine;
  }

  /** Old jobs go after 7 days (at most once an hour) */
  private async prune() {
    if (Date.now() - this.lastPrune < 3_600_000) return;
    this.lastPrune = Date.now();
    await this.prisma.printJob.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } } });
    await this.prisma.printPairCode.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  }
}

type AgentReq = { headers?: { authorization?: string }; ip?: string };

