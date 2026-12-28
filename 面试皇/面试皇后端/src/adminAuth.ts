import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { BillingStore } from './store';

const COOKIE_NAME = 'coach_admin';
const SESSION_SECONDS = 12 * 60 * 60;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURE_CLIENTS = 10_000;

export class AdminError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function createPasswordHash(password: string): string {
  if (password.length < 12 || password.length > 200) throw new Error('管理员密码需要 12 至 200 个字符');
  const salt = randomBytes(24);
  const derived = scryptSync(password, salt, 64);
  return `scrypt:${salt.toString('base64url')}:${derived.toString('base64url')}`;
}

function parsePasswordHash(encoded: string): { salt: Buffer; expected: Buffer } | null {
  const parts = encoded.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt' ||
    !/^[A-Za-z0-9_-]+$/.test(parts[1]) || !/^[A-Za-z0-9_-]+$/.test(parts[2])) return null;
  try {
    const salt = Buffer.from(parts[1], 'base64url');
    const expected = Buffer.from(parts[2], 'base64url');
    if (salt.length !== 24 || expected.length !== 64 ||
      salt.toString('base64url') !== parts[1] || expected.toString('base64url') !== parts[2]) return null;
    return { salt, expected };
  } catch { return null; }
}

export function isPasswordHash(encoded: string): boolean { return parsePasswordHash(encoded) !== null; }

export function verifyPassword(password: string, encoded: string): boolean {
  const parsed = parsePasswordHash(encoded);
  if (!parsed) return false;
  try {
    const actual = scryptSync(password, parsed.salt, parsed.expected.length);
    return timingSafeEqual(actual, parsed.expected);
  } catch { return false; }
}

function cookieToken(request: IncomingMessage): string | null {
  const raw = request.headers.cookie ?? '';
  const match = new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([A-Za-z0-9_-]{43})`).exec(raw);
  return match?.[1] ?? null;
}

function clientAddress(request: IncomingMessage, trustProxyHeaders: boolean): string {
  const peer = request.socket.remoteAddress ?? 'unknown';
  if (!trustProxyHeaders) return peer;
  const forwarded = request.headers['x-real-ip'];
  return typeof forwarded === 'string' && isIP(forwarded.trim()) ? forwarded.trim() : peer;
}

export class AdminAuth {
  private readonly failed = new Map<string, { count: number; until: number }>();
  private lastFailureSweep = 0;

  constructor(private readonly store: BillingStore, private readonly username: string,
    private readonly passwordHash: string, private readonly publicUrl: string,
    private readonly trustProxyHeaders = false) {}

  get configured(): boolean { return Boolean(this.username && this.passwordHash); }

  requireAdmin(request: IncomingMessage): string {
    const token = cookieToken(request);
    if (!token || !this.store.hasAdminSession(token)) throw new AdminError(401, '管理员登录已过期');
    return token;
  }

  assertSameOrigin(request: IncomingMessage): void {
    const origin = request.headers.origin;
    const expected = this.publicUrl ? new URL(this.publicUrl).origin : `http://${request.headers.host}`;
    if (!origin || origin !== expected) throw new AdminError(403, '请求来源不匹配');
  }

  login(request: IncomingMessage, username: string, password: string): string {
    if (!this.configured) throw new AdminError(503, '管理员账户尚未配置');
    const now = Date.now();
    if (now - this.lastFailureSweep >= 60_000) {
      for (const [address, failure] of this.failed) {
        if (failure.until <= now) this.failed.delete(address);
      }
      this.lastFailureSweep = now;
    }
    const client = clientAddress(request, this.trustProxyHeaders);
    const attempt = this.failed.get(client);
    if (attempt && attempt.until > now && attempt.count >= 5) throw new AdminError(429, '登录尝试过多，请稍后再试');
    if (username !== this.username || !verifyPassword(password, this.passwordHash)) {
      const count = attempt && attempt.until > now ? attempt.count + 1 : 1;
      if (!this.failed.has(client) && this.failed.size >= MAX_FAILURE_CLIENTS) {
        this.failed.delete(this.failed.keys().next().value!);
      }
      this.failed.set(client, { count, until: now + FAILURE_WINDOW_MS });
      throw new AdminError(401, '用户名或密码错误');
    }
    this.failed.delete(client);
    const token = randomBytes(32).toString('base64url');
    this.store.createAdminSession(token);
    return token;
  }

  cookie(token: string | null): string {
    const secure = this.publicUrl.startsWith('https:') ? '; Secure' : '';
    return `${COOKIE_NAME}=${token ?? ''}; Path=/admin; HttpOnly; SameSite=Strict${secure}; Max-Age=${token ? SESSION_SECONDS : 0}`;
  }

  logout(request: IncomingMessage): void {
    const token = cookieToken(request);
    if (token) this.store.revokeAdminSession(token);
  }
}
