import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_FRAME_BUFFER = MAX_MESSAGE_BYTES + 32;
const decoder = new TextDecoder('utf-8', { fatal: true });

function sendFrame(socket: Socket, opcode: number, payload: Buffer): void {
  if (socket.destroyed) return;
  const prefix = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length])
    : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  socket.write(Buffer.concat([prefix, payload]));
}

export class LocalWebSocket {
  onText: (text: string) => void = () => undefined;
  onClose: () => void = () => undefined;
  private pending = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentedBytes = 0;
  private fragmented = false;
  private closed = false;
  private closeNotified = false;

  constructor(private readonly socket: Socket, head: Buffer) {
    socket.setNoDelay(true);
    socket.setTimeout(30_000, () => this.close(1001, 'idle timeout'));
    socket.on('data', data => this.receive(data));
    socket.on('close', () => this.notifyClose());
    socket.on('error', () => this.notifyClose());
    if (head.length) queueMicrotask(() => this.receive(head));
  }

  send(value: unknown): void {
    if (this.closed) return;
    const payload = Buffer.from(JSON.stringify(value), 'utf8');
    if (payload.length > MAX_MESSAGE_BYTES) {
      this.close(1009, 'message too large');
      return;
    }
    sendFrame(this.socket, 1, payload);
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    const reasonBytes = Buffer.from(reason, 'utf8').subarray(0, 120);
    const payload = Buffer.allocUnsafe(2 + reasonBytes.length);
    payload.writeUInt16BE(code, 0);
    reasonBytes.copy(payload, 2);
    sendFrame(this.socket, 8, payload);
    this.socket.end();
    this.notifyClose();
  }

  get bufferedBytes(): number {
    return this.socket.writableLength;
  }

  private notifyClose(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closed = true;
    this.onClose();
  }

  private receive(data: Buffer): void {
    if (this.closed) return;
    this.pending = Buffer.concat([this.pending, data]);
    while (this.pending.length >= 2 && !this.closed) {
      const first = this.pending[0];
      const second = this.pending[1];
      const fin = !!(first & 0x80);
      const opcode = first & 0x0f;
      const masked = !!(second & 0x80);
      if (first & 0x70 || !masked) {
        this.close(1002, 'invalid frame');
        return;
      }
      let length = second & 0x7f;
      let cursor = 2;
      if (length === 126) {
        if (this.pending.length < 4) return;
        length = this.pending.readUInt16BE(2);
        cursor = 4;
      } else if (length === 127) {
        if (this.pending.length < 10) return;
        const extended = this.pending.readBigUInt64BE(2);
        if (extended > BigInt(MAX_MESSAGE_BYTES)) {
          this.close(1009, 'frame too large');
          return;
        }
        length = Number(extended);
        cursor = 10;
      }
      const control = opcode >= 8;
      if (length > MAX_MESSAGE_BYTES || (control && (!fin || length > 125))) {
        this.close(control ? 1002 : 1009, 'invalid frame length');
        return;
      }
      if (this.pending.length < cursor + 4 + length) return;
      const mask = this.pending.subarray(cursor, cursor + 4);
      cursor += 4;
      const payload = Buffer.from(this.pending.subarray(cursor, cursor + length));
      this.pending = this.pending.subarray(cursor + length);
      for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index & 3];
      if (control) {
        if (opcode === 8) {
          this.close(1000);
          return;
        }
        if (opcode === 9) sendFrame(this.socket, 10, payload);
        else if (opcode !== 10) this.close(1002, 'unsupported control frame');
        continue;
      }
      if (opcode === 1) {
        if (this.fragmented) {
          this.close(1002, 'unexpected text frame');
          return;
        }
        this.fragmented = !fin;
        this.fragments = [payload];
        this.fragmentedBytes = payload.length;
      } else if (opcode === 0 && this.fragmented) {
        this.fragments.push(payload);
        this.fragmentedBytes += payload.length;
      } else {
        this.close(opcode === 2 ? 1003 : 1002, 'unsupported frame');
        return;
      }
      if (this.fragmentedBytes > MAX_MESSAGE_BYTES) {
        this.close(1009, 'message too large');
        return;
      }
      if (fin) {
        this.fragmented = false;
        try {
          this.onText(decoder.decode(Buffer.concat(this.fragments)));
        } catch {
          this.close(1007, 'invalid message');
        }
        this.fragments = [];
        this.fragmentedBytes = 0;
      }
    }
    if (this.pending.length > MAX_FRAME_BUFFER) this.close(1009, 'frame too large');
  }
}

export function acceptWebSocket(request: IncomingMessage, socket: Socket, head: Buffer): LocalWebSocket | null {
  const reject = (status: number): null => {
    socket.end('HTTP/1.1 ' + status + ' Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return null;
  };
  if (request.method !== 'GET' || request.url !== '/asr') return reject(404);
  const origin = request.headers.origin;
  if (origin && origin !== 'null' && origin !== 'file://' &&
      !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return reject(403);
  if (request.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !request.headers.connection?.toLowerCase().split(',').map(value => value.trim()).includes('upgrade') ||
      request.headers['sec-websocket-version'] !== '13') return reject(400);
  const key = request.headers['sec-websocket-key'];
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key) ||
      Buffer.from(key, 'base64').length !== 16) return reject(400);
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  return new LocalWebSocket(socket, head);
}
