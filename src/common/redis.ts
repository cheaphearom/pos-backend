// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// Shared state for when several copies of the API run side by side (API_COPIES / BROWN_API_COPIES in deploy/.env):
//  - RedisBus: tells the other copies about an event (a new print job for a store, promotions changed...).
//  - RedisThrottlerStorage: one rate-limit count for all copies instead of one per copy.
// Both keep working on their own if Redis is down: messages then reach this copy only, and the rate limit falls
// back to this copy's memory. Off in unit tests (NODE_ENV=test).
import { Global, Injectable, Logger, Module, OnModuleDestroy } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { config } from '../config';

const off = () => process.env.NODE_ENV === 'test';

function connect(url: string, name: string, log: Logger): Redis {
  const r = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: true, connectionName: name });
  let warned = false;
  r.on('error', (e) => {
    if (!warned) log.warn(`Redis (${name}): ${e.message}`);
    warned = true;
  });
  r.on('ready', () => { warned = false; });
  return r;
}

type Handler = (message: string) => void;

@Injectable()
export class RedisBus implements OnModuleDestroy {
  private readonly log = new Logger('RedisBus');
  /** This copy's id: its own messages are not handed back to it */
  readonly copyId = randomUUID();
  private pub?: Redis;
  private sub?: Redis;
  private cmd?: Redis;
  private readonly handlers = new Map<string, Set<Handler>>();

  /** A Redis connection for plain commands (get / set), or null in unit tests */
  client(): Redis | null {
    if (off()) return null;
    this.cmd ??= connect(config.redisUrl, 'pos-cmd', this.log);
    return this.cmd;
  }

  /** Sends a message to the other copies. Never throws. */
  publish(channel: string, message: string): void {
    if (off()) return;
    this.pub ??= connect(config.redisUrl, 'pos-pub', this.log);
    this.pub.publish(channel, JSON.stringify({ from: this.copyId, message })).catch(() => undefined);
  }

  /** Calls fn for every message the other copies send on this channel */
  on(channel: string, fn: Handler): void {
    if (off()) return;
    if (!this.sub) {
      this.sub = connect(config.redisUrl, 'pos-sub', this.log);
      this.sub.on('message', (ch: string, raw: string) => {
        try {
          const { from, message } = JSON.parse(raw) as { from: string; message: string };
          if (from === this.copyId) return;
          for (const h of this.handlers.get(ch) ?? []) h(message);
        } catch {
          /* not one of ours */
        }
      });
    }
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
      this.sub.subscribe(channel).catch(() => undefined); // ioredis subscribes again after a reconnect
    }
    set.add(fn);
  }

  async onModuleDestroy() {
    for (const r of [this.pub, this.sub, this.cmd]) r?.disconnect();
  }
}

@Global()
@Module({ providers: [RedisBus], exports: [RedisBus] })
export class RedisModule {}

// Counts hits in a fixed window; once over the limit the caller is blocked for blockDuration.
const HIT = `
local hits = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if hits == 1 or ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
local blocked = redis.call('PTTL', KEYS[2])
if blocked < 0 then blocked = 0 end
if blocked == 0 and hits > tonumber(ARGV[2]) and tonumber(ARGV[3]) > 0 then
  redis.call('SET', KEYS[2], '1', 'PX', ARGV[3]); blocked = tonumber(ARGV[3])
end
return {hits, ttl, blocked}`;

/** Rate-limit counts kept in Redis, shared by every copy of the API */
export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly log = new Logger('RateLimit');
  private readonly local = new ThrottlerStorageService();
  private redis?: Redis;

  constructor(private readonly url: string) {}

  async increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string) {
    if (off()) return this.local.increment(key, ttl, limit, blockDuration, throttlerName);
    this.redis ??= connect(this.url, 'pos-ratelimit', this.log);
    try {
      const k = `rl:${throttlerName}:${key}`;
      const [hits, ttlMs, blockedMs] = (await this.redis.eval(HIT, 2, k, `${k}:b`, ttl, limit, blockDuration)) as number[];
      const isBlocked = blockDuration > 0 ? blockedMs > 0 : hits > limit;
      return {
        totalHits: hits,
        timeToExpire: Math.ceil(ttlMs / 1000),
        isBlocked,
        timeToBlockExpire: isBlocked ? Math.ceil((blockDuration > 0 ? blockedMs : ttlMs) / 1000) : 0,
      };
    } catch {
      // Redis down: count in this copy's memory so the API keeps answering
      return this.local.increment(key, ttl, limit, blockDuration, throttlerName);
    }
  }
}
