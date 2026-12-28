import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import nodemailer, { type Transporter } from 'nodemailer';
import { defaultEmailSettings, emailSettingsInput, loadEmailSettings, saveEmailSettings, type EmailSettings } from './emailSettings';
import { EmailAuthError, normalizeEmail, type EmailPurpose } from './emailValidation';

interface CapturedMail {
  id: string; recipient: string; purpose: EmailPurpose | 'test'; code: string;
  createdAt: number; expiresAt: number;
}
interface QueuedMail extends CapturedMail { eligible: boolean; generation: number }

export class EmailService {
  private settings: EmailSettings;
  private updatedAt: number | null;
  private inbox: CapturedMail[] = [];
  private queue: QueuedMail[] = [];
  private working = 0;
  private generation = 0;
  private closed = false;
  private testInFlight = false;
  private lastTestAt = -Infinity;
  private transports = new Set<Transporter>();
  private tasks = new Set<Promise<void>>();
  private lastDeliveryFailure: string | null = null;

  constructor(private readonly db: DatabaseSync, private readonly key: Buffer | null, readonly development: boolean) {
    const saved = loadEmailSettings(db, key, development);
    this.settings = saved?.values ?? defaultEmailSettings(development);
    this.updatedAt = saved?.updatedAt ?? null;
  }

  get mode(): EmailSettings['mode'] { return this.settings.mode; }
  get registrationEnabled(): boolean { return this.settings.registrationEnabled; }

  private unavailable(settings = this.settings): string | null {
    if (!this.key) return '请在后端设置固定的 COACH_PROVIDER_CONFIG_KEY';
    if (!settings.enabled) return '邮件服务尚未开启';
    if (settings.mode === 'development') return this.development ? null : '正式环境不允许本地邮件捕获';
    if (!settings.host || !settings.username || !settings.password || !settings.fromAddress) return '请完整配置 SMTP 主机、账号、密码和发件邮箱';
    return null;
  }

  get ready(): boolean { return !this.closed && this.unavailable() === null; }

  status() {
    const { password, ...visible } = this.settings;
    return { ...visible, passwordConfigured: Boolean(password), updatedAt: this.updatedAt,
      ready: this.ready, unavailableReason: this.unavailable(), canEdit: Boolean(this.key),
      developmentAllowed: this.development, lastDeliveryFailure: this.lastDeliveryFailure };
  }

  save(input: Record<string, unknown>) {
    if (!this.key) throw new EmailAuthError(503, 'EMAIL_UNAVAILABLE', '后端尚未配置邮件加密密钥');
    const next = emailSettingsInput(input, this.settings, this.development);
    this.updatedAt = saveEmailSettings(this.db, this.key, next);
    this.settings = next;
    this.generation++;
    this.inbox = [];
    this.queue = [];
    this.lastDeliveryFailure = null;
    return this.status();
  }

  assertAvailable(purpose: EmailPurpose): void {
    if (!this.ready || (purpose === 'register' && !this.registrationEnabled)) {
      throw new EmailAuthError(503, 'EMAIL_UNAVAILABLE', purpose === 'register' && !this.registrationEnabled ? '邮箱注册暂未开放' : '邮件服务暂不可用');
    }
    if (this.queue.length >= 100) throw new EmailAuthError(429, 'RATE_LIMITED', '邮件请求较多，请稍后重试', 60);
  }

  enqueue(recipient: string, purpose: EmailPurpose, code: string, eligible: boolean, expiresAt: number, now: number): void {
    this.queue.push({ id: randomUUID(), recipient, purpose, code, eligible, expiresAt, createdAt: now, generation: this.generation });
    this.pump();
  }

  private pump(): void {
    while (!this.closed && this.working < 2 && this.queue.length) {
      const item = this.queue.shift()!;
      this.working++;
      const values = { ...this.settings };
      const task = (async () => {
        if (!item.eligible || item.generation !== this.generation || item.expiresAt <= Date.now()) return;
        try { await this.deliver(item, values); }
        catch {
          // SMTP exceptions can include authentication or recipient data.
          this.lastDeliveryFailure = '最近一次邮件投递失败，请检查配置并使用测试发送';
        }
      })().finally(() => { this.working--; this.tasks.delete(task); this.pump(); });
      this.tasks.add(task);
    }
  }

  private async deliver(mail: CapturedMail, settings: EmailSettings): Promise<'captured' | 'accepted'> {
    if (settings.mode === 'development') {
      if (!this.development) throw new Error('Development delivery is disabled');
      this.inbox = this.inbox.filter(item => item.expiresAt > Date.now()).slice(-99);
      this.inbox.push({ ...mail });
      return 'captured';
    }
    const transport = nodemailer.createTransport({
      host: settings.host, port: settings.port, secure: settings.security === 'tls',
      requireTLS: settings.security === 'starttls',
      auth: { user: settings.username, pass: settings.password },
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
      connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 10000,
      disableFileAccess: true, disableUrlAccess: true, logger: false, debug: false,
    });
    this.transports.add(transport);
    try {
      const purpose = mail.purpose === 'register' ? '注册账号' : mail.purpose === 'reset_password' ? '重置密码' : '邮件服务测试';
      const info = await transport.sendMail({
        from: { name: settings.fromName, address: settings.fromAddress },
        to: [{ address: mail.recipient, name: '' }],
        subject: '面试皇 · ' + purpose,
        text: mail.purpose === 'test' ? '这是一封面试皇管理员发起的邮件服务测试邮件。' :
          '您正在' + purpose + '，验证码为 ' + mail.code + '，10 分钟内有效。如非本人操作，请忽略本邮件。请勿将验证码提供给他人。',
        disableFileAccess: true, disableUrlAccess: true,
      });
      if (!info.accepted?.length) throw new Error('SMTP did not accept the recipient');
      return 'accepted';
    } finally { transport.close(); this.transports.delete(transport); }
  }

  developmentInbox(limit = 20, now = Date.now()) {
    if (!this.development || this.settings.mode !== 'development' || !this.settings.enabled) {
      throw new EmailAuthError(404, 'NOT_FOUND', '接口不存在');
    }
    this.inbox = this.inbox.filter(item => item.expiresAt > now);
    return { items: this.inbox.slice(-limit).reverse().map(item => ({
      id: item.id, recipient: item.recipient, purpose: item.purpose, code: item.code,
      createdAt: item.createdAt, expiresAt: item.expiresAt,
    })) };
  }

  async test(input: Record<string, unknown>, now = Date.now()) {
    if (this.testInFlight || now - this.lastTestAt < 10_000) throw new EmailAuthError(429, 'RATE_LIMITED', '测试操作过于频繁', 10);
    const recipient = normalizeEmail(input.recipient);
    if (input.draft !== undefined && (!input.draft || typeof input.draft !== 'object' || Array.isArray(input.draft))) {
      throw new EmailAuthError(400, 'VALIDATION_ERROR', '测试配置无效');
    }
    const values = input.draft ? emailSettingsInput(input.draft as Record<string, unknown>, this.settings, this.development) : this.settings;
    const reason = this.unavailable(values);
    if (reason) throw new EmailAuthError(503, 'EMAIL_UNAVAILABLE', reason);
    this.testInFlight = true;
    this.lastTestAt = now;
    try {
      const delivery = await this.deliver({ id: randomUUID(), recipient, purpose: 'test', code: '',
        createdAt: now, expiresAt: now + 600_000 }, values);
      return { ok: true, delivery, message: delivery === 'captured' ? '测试邮件已被本地收件箱捕获，不会发送真实邮件' : 'SMTP 已接受投递，请到指定邮箱确认收件' };
    } catch { throw new EmailAuthError(503, 'EMAIL_UNAVAILABLE', '测试发送失败，请检查 SMTP 配置、网络及服务商权限'); }
    finally { this.testInFlight = false; }
  }

  async drain(): Promise<void> { while (this.tasks.size) await Promise.allSettled([...this.tasks]); }
  close(): void {
    this.closed = true;
    this.queue = [];
    this.inbox = [];
    for (const transport of this.transports) transport.close();
  }
}
