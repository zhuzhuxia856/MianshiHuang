import { createPublicKey, randomBytes, sign, verify, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';

export interface WechatConfig {
  publicUrl: string;
  openAppId: string;
  openAppSecret: string;
  payAppId: string;
  merchantId: string;
  merchantSerial: string;
  merchantPrivateKeyPath: string;
  platformVerifierPath: string;
  platformVerifierSerial: string;
  platformVerifiers?: Record<string, string>;
}

export class WechatPayError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

export function loginConfigured(config: WechatConfig): boolean {
  return Boolean(config.publicUrl && config.openAppId && config.openAppSecret);
}

export function payConfigured(config: WechatConfig): boolean {
  return Boolean(config.publicUrl && config.payAppId && config.merchantId && config.merchantSerial &&
    config.merchantPrivateKeyPath && ((config.platformVerifierPath && config.platformVerifierSerial) ||
      Object.keys(config.platformVerifiers ?? {}).length));
}

export function wechatLoginUrl(config: WechatConfig, state: string): string {
  const url = new URL('https://open.weixin.qq.com/connect/qrconnect');
  url.searchParams.set('appid', config.openAppId);
  url.searchParams.set('redirect_uri', `${config.publicUrl}/auth/wechat/callback`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'snsapi_login');
  url.searchParams.set('state', state);
  url.hash = 'wechat_redirect';
  return url.toString();
}

export async function exchangeWechatCode(config: WechatConfig, code: string): Promise<string> {
  const url = new URL('https://api.weixin.qq.com/sns/oauth2/access_token');
  url.searchParams.set('appid', config.openAppId);
  url.searchParams.set('secret', config.openAppSecret);
  url.searchParams.set('code', code);
  url.searchParams.set('grant_type', 'authorization_code');
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  const data = await response.json() as { openid?: string; errcode?: number; errmsg?: string };
  if (!response.ok || !data.openid || data.errcode) throw new Error(`微信授权失败：${data.errmsg ?? response.status}`);
  return data.openid;
}

function verifyPlatformSignature(config: WechatConfig, raw: string, serial: string | null,
  timestamp: string | null, nonce: string | null, signature: string | null): void {
  const verifierPath = serial && config.platformVerifiers && Object.hasOwn(config.platformVerifiers, serial)
    ? config.platformVerifiers[serial] : serial === config.platformVerifierSerial ? config.platformVerifierPath : '';
  if (!verifierPath || !timestamp || !nonce || !signature ||
    !/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
    throw new Error('微信支付签名信息无效');
  }
  const verifierPem = readFileSync(verifierPath, 'utf8');
  const verifier = verifierPem.includes('BEGIN CERTIFICATE')
    ? new X509Certificate(verifierPem).publicKey : createPublicKey(verifierPem);
  if (!verify('RSA-SHA256', Buffer.from(`${timestamp}\n${nonce}\n${raw}\n`), verifier, Buffer.from(signature, 'base64'))) {
    throw new Error('微信支付签名验证失败');
  }
}

function headerValue(value: string | string[] | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

export function verifyWechatNotification(config: WechatConfig, headers: IncomingHttpHeaders, rawBody: string): void {
  verifyPlatformSignature(config, rawBody, headerValue(headers['wechatpay-serial']),
    headerValue(headers['wechatpay-timestamp']), headerValue(headers['wechatpay-nonce']),
    headerValue(headers['wechatpay-signature']));
}

async function payRequest<T>(config: WechatConfig, method: 'GET' | 'POST', path: string, body?: object,
  shutdownSignal?: AbortSignal, expectNoContent = false): Promise<T> {
  const nonce = randomBytes(16).toString('hex');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const payload = body ? JSON.stringify(body) : '';
  const message = `${method}\n${path}\n${timestamp}\n${nonce}\n${payload}\n`;
  const privateKey = readFileSync(config.merchantPrivateKeyPath, 'utf8');
  const signature = sign('RSA-SHA256', Buffer.from(message), privateKey).toString('base64');
  const authorization = `WECHATPAY2-SHA256-RSA2048 mchid="${config.merchantId}",nonce_str="${nonce}",timestamp="${timestamp}",serial_no="${config.merchantSerial}",signature="${signature}"`;
  const response = await fetch(`https://api.mch.weixin.qq.com${path}`, {
    method,
    headers: { Authorization: authorization, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? payload : undefined,
    signal: shutdownSignal ? AbortSignal.any([AbortSignal.timeout(10_000), shutdownSignal]) : AbortSignal.timeout(10_000),
  });
  const raw = await response.text();
  if (!response.ok) {
    const detail = raw.slice(0, 300);
    let code: string | undefined;
    try {
      const error = JSON.parse(raw) as { code?: unknown };
      if (typeof error.code === 'string') code = error.code;
    } catch { /* WeChat may return a non-JSON gateway error. */ }
    throw new WechatPayError(response.status, `微信支付接口失败 (${response.status})：${detail}`, code);
  }
  if (expectNoContent) {
    if (response.status !== 204 || raw) throw new Error('微信关单响应格式无效');
    return undefined as T;
  }
  const responseSerial = response.headers.get('wechatpay-serial');
  const responseTimestamp = response.headers.get('wechatpay-timestamp');
  const responseNonce = response.headers.get('wechatpay-nonce');
  const responseSignature = response.headers.get('wechatpay-signature');
  verifyPlatformSignature(config, raw, responseSerial, responseTimestamp, responseNonce, responseSignature);
  return JSON.parse(raw) as T;
}

export async function createNativePayment(config: WechatConfig, order: { id: string; minutes: number; amountFen: number }): Promise<string> {
  const result = await payRequest<{ code_url?: string }>(config, 'POST', '/v3/pay/transactions/native', {
    appid: config.payAppId,
    mchid: config.merchantId,
    description: `面试练习 ${order.minutes} 分钟`,
    out_trade_no: order.id,
    notify_url: `${config.publicUrl}/pay/wechat/notify`,
    amount: { total: order.amountFen, currency: 'CNY' },
  });
  if (!result.code_url?.startsWith('weixin://')) throw new Error('微信支付未返回有效的二维码链接');
  return result.code_url;
}

export async function closeNativePayment(config: WechatConfig, orderId: string,
  shutdownSignal?: AbortSignal): Promise<void> {
  const path = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderId)}/close`;
  await payRequest<void>(config, 'POST', path, { mchid: config.merchantId }, shutdownSignal, true);
}

export async function queryNativePayment(config: WechatConfig, orderId: string,
  shutdownSignal?: AbortSignal): Promise<{ paid: boolean; closed: boolean; amountFen: number; tradeState: string }> {
  const path = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderId)}?mchid=${encodeURIComponent(config.merchantId)}`;
  const result = await payRequest<{ trade_state?: string; amount?: { total?: number }; appid?: string; mchid?: string; out_trade_no?: string }>(config, 'GET', path, undefined, shutdownSignal);
  if (result.out_trade_no !== orderId || result.mchid !== config.merchantId || result.appid !== config.payAppId) {
    throw new Error('微信支付订单信息不匹配');
  }
  return { paid: result.trade_state === 'SUCCESS',
    closed: ['CLOSED', 'REVOKED', 'PAYERROR', 'REFUND'].includes(result.trade_state ?? ''),
    amountFen: result.amount?.total ?? -1, tradeState: result.trade_state ?? 'UNKNOWN' };
}

interface RefundRequest { id: string; orderId: string; amountFen: number; reason: string }
interface RefundResponse { status?: string; out_refund_no?: string; out_trade_no?: string;
  amount?: { refund?: number; total?: number } }

function refundStatus(result: RefundResponse, refund: RefundRequest): 'pending' | 'success' | 'failed' {
  if (result.out_refund_no !== refund.id || result.out_trade_no !== refund.orderId ||
    result.amount?.refund !== refund.amountFen || result.amount?.total !== refund.amountFen) {
    throw new Error('微信退款信息不匹配');
  }
  if (result.status === 'SUCCESS') return 'success';
  if (result.status === 'CLOSED') return 'failed';
  return 'pending';
}

export async function createWechatRefund(config: WechatConfig, refund: RefundRequest,
  shutdownSignal?: AbortSignal): Promise<'pending' | 'success' | 'failed'> {
  const result = await payRequest<RefundResponse>(config, 'POST', '/v3/refund/domestic/refunds', {
    out_trade_no: refund.orderId,
    out_refund_no: refund.id,
    reason: refund.reason,
    notify_url: `${config.publicUrl}/pay/wechat/refund-notify`,
    amount: { refund: refund.amountFen, total: refund.amountFen, currency: 'CNY' },
  }, shutdownSignal);
  return refundStatus(result, refund);
}

export async function queryWechatRefund(config: WechatConfig, refund: RefundRequest,
  shutdownSignal?: AbortSignal): Promise<'pending' | 'success' | 'failed'> {
  const result = await payRequest<RefundResponse>(config, 'GET',
    `/v3/refund/domestic/refunds/${encodeURIComponent(refund.id)}`, undefined, shutdownSignal);
  return refundStatus(result, refund);
}
