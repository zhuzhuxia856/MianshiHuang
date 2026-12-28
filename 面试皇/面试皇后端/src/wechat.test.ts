import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeNativePayment, createNativePayment, createWechatRefund, queryNativePayment, queryWechatRefund,
  verifyWechatNotification, type WechatConfig } from './wechat';

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of directories) {
    if (!directory.startsWith(tmpdir())) throw new Error('Test cleanup path escaped temp directory');
    rmSync(directory, { recursive: true, force: true });
  }
  directories.length = 0;
});

function keys(): { config: WechatConfig; platformPrivate: string } {
  const directory = mkdtempSync(join(tmpdir(), 'coach-wechat-test-'));
  directories.push(directory);
  const merchant = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const platform = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const merchantPath = join(directory, 'merchant.pem');
  const platformPath = join(directory, 'platform.pem');
  writeFileSync(merchantPath, merchant.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  writeFileSync(platformPath, platform.publicKey.export({ type: 'spki', format: 'pem' }));
  return {
    config: { publicUrl: 'https://example.com', openAppId: '', openAppSecret: '', payAppId: 'wxpay-app',
      merchantId: '1234567890', merchantSerial: 'merchant-serial', merchantPrivateKeyPath: merchantPath,
      platformVerifierPath: platformPath, platformVerifierSerial: 'platform-serial' },
    platformPrivate: platform.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function signedResponse(body: object, privateKey: string, valid = true): Response {
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = 'platform-nonce';
  const signature = sign('RSA-SHA256', Buffer.from(`${timestamp}\n${nonce}\n${raw}\n`), privateKey).toString('base64');
  return new Response(raw, { status: 200, headers: {
    'Wechatpay-Serial': 'platform-serial', 'Wechatpay-Timestamp': timestamp,
    'Wechatpay-Nonce': nonce, 'Wechatpay-Signature': valid ? signature : Buffer.from('wrong').toString('base64'),
  } });
}

describe('WeChat Pay response verification', () => {
  it('accepts a signed Native QR and signed paid-order query', async () => {
    const { config, platformPrivate } = keys();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(signedResponse({ code_url: 'weixin://wxpay/bizpayurl?pr=test' }, platformPrivate))
      .mockResolvedValueOnce(signedResponse({ trade_state: 'SUCCESS', amount: { total: 990 },
        appid: config.payAppId, mchid: config.merchantId, out_trade_no: 'ORDER1' }, platformPrivate));
    vi.stubGlobal('fetch', fetchMock);
    expect(await createNativePayment(config, { id: 'ORDER1', minutes: 30, amountFen: 990 })).toContain('weixin://');
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ Authorization: expect.stringContaining('serial_no="merchant-serial"') });
    expect(await queryNativePayment(config, 'ORDER1')).toEqual({ paid: true, closed: false, amountFen: 990, tradeState: 'SUCCESS' });
  });

  it('rejects an unsigned or incorrectly signed payment result', async () => {
    const { config, platformPrivate } = keys();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(signedResponse({ code_url: 'weixin://wxpay/test' }, platformPrivate, false)));
    await expect(createNativePayment(config, { id: 'ORDER2', minutes: 30, amountFen: 990 })).rejects.toThrow('签名验证失败');
  });

  it('recognizes an order closed by WeChat without crediting it', async () => {
    const { config, platformPrivate } = keys();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(signedResponse({ trade_state: 'CLOSED',
      amount: { total: 990 }, appid: config.payAppId, mchid: config.merchantId,
      out_trade_no: 'ORDER3' }, platformPrivate)));
    expect(await queryNativePayment(config, 'ORDER3')).toEqual({ paid: false, closed: true, amountFen: 990, tradeState: 'CLOSED' });
  });

  it('sends a signed close request and requires the documented empty response', async () => {
    const { config } = keys();
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await closeNativePayment(config, 'ORDER4');
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.mch.weixin.qq.com/v3/pay/transactions/out-trade-no/ORDER4/close');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ mchid: config.merchantId }),
      headers: { Authorization: expect.stringContaining('serial_no="merchant-serial"') } });
    await expect(closeNativePayment(config, 'ORDER4')).rejects.toThrow('关单响应格式无效');
  });

  it('verifies notification signatures before they can trigger reconciliation', () => {
    const { config, platformPrivate } = keys();
    const raw = JSON.stringify({ id: 'notification-1', event_type: 'TRANSACTION.SUCCESS' });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = 'callback-nonce';
    const signature = sign('RSA-SHA256', Buffer.from(`${timestamp}\n${nonce}\n${raw}\n`), platformPrivate).toString('base64');
    const headers = { 'wechatpay-serial': config.platformVerifierSerial, 'wechatpay-timestamp': timestamp,
      'wechatpay-nonce': nonce, 'wechatpay-signature': signature };
    expect(() => verifyWechatNotification(config, headers, raw)).not.toThrow();
    expect(() => verifyWechatNotification(config, headers, raw + ' ')).toThrow('签名验证失败');
    expect(() => verifyWechatNotification(config, { ...headers, 'wechatpay-serial': 'unknown' }, raw)).toThrow('签名信息无效');
  });

  it('accepts a second verifier during payment key rotation', () => {
    const { config } = keys();
    const next = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const nextPath = join(dirname(config.platformVerifierPath), 'next-platform.pem');
    writeFileSync(nextPath, next.publicKey.export({ type: 'spki', format: 'pem' }));
    config.platformVerifiers = { 'next-serial': nextPath };
    const raw = '{"id":"notification-2"}';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = 'next-nonce';
    const signature = sign('RSA-SHA256', Buffer.from(`${timestamp}\n${nonce}\n${raw}\n`),
      next.privateKey).toString('base64');
    expect(() => verifyWechatNotification(config, { 'wechatpay-serial': 'next-serial',
      'wechatpay-timestamp': timestamp, 'wechatpay-nonce': nonce, 'wechatpay-signature': signature }, raw)).not.toThrow();
  });

  it('creates and queries a signed full refund with matching order and amount', async () => {
    const { config, platformPrivate } = keys();
    const refund = { id: 'REFUND1', orderId: 'ORDER1', amountFen: 990, reason: '用户申请退款' };
    const accepted = { status: 'PROCESSING', out_refund_no: refund.id, out_trade_no: refund.orderId,
      amount: { refund: 990, total: 990 } };
    const completed = { ...accepted, status: 'SUCCESS' };
    const fetchMock = vi.fn().mockResolvedValueOnce(signedResponse(accepted, platformPrivate))
      .mockResolvedValueOnce(signedResponse(completed, platformPrivate));
    vi.stubGlobal('fetch', fetchMock);
    expect(await createWechatRefund(config, refund)).toBe('pending');
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toMatchObject({
      out_trade_no: refund.orderId, out_refund_no: refund.id, amount: { refund: 990, total: 990 },
    });
    expect(await queryWechatRefund(config, refund)).toBe('success');
  });
});
