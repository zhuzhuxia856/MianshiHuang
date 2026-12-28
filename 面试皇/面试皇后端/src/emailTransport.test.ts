import { createServer, type Socket, type AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { BillingStore } from './store';
import { EmailService } from './emailService';

it('bounds a real SMTP greeting timeout and never sends credentials before STARTTLS', async () => {
  const sockets = new Set<Socket>();
  const received: Buffer[] = [];
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('data', data => received.push(data));
    socket.on('close', () => sockets.delete(socket));
    // A local fixture accepts TCP but never sends an SMTP greeting.
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const store = new BillingStore(':memory:');
  const mail = new EmailService(store.db, randomBytes(32), true);
  try {
    await expect(mail.test({ recipient: 'fixture@example.com', draft: {
      enabled: true, mode: 'smtp', host: '127.0.0.1', port: (server.address() as AddressInfo).port,
      security: 'starttls', username: 'fixture@example.com', fromAddress: 'fixture@example.com', password: 'fixture-authorization-only',
    } })).rejects.toMatchObject({ status: 503, code: 'EMAIL_UNAVAILABLE', message: '测试发送失败，请检查 SMTP 配置、网络及服务商权限' });
    expect(Buffer.concat(received).length).toBe(0);
    expect(store.db.prepare('SELECT * FROM email_config').all()).toHaveLength(0);
  } finally {
    mail.close(); store.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 15000);
