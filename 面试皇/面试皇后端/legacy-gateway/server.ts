import { createServer } from 'node:http';
import { Socket, type AddressInfo } from 'node:net';
import { GatewaySession } from './session';
import { BatchTranscriptionProvider, type AsrProvider } from './transcribe';
import { acceptWebSocket, type LocalWebSocket } from './websocket';

export interface LocalAsrGateway {
  url: string;
  close(): Promise<void>;
}

export async function startLocalAsrGateway(
  { port = 0, provider = new BatchTranscriptionProvider() }: { port?: number; provider?: AsrProvider } = {},
): Promise<LocalAsrGateway> {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('Invalid gateway port');
  const connections = new Set<LocalWebSocket>();
  const server = createServer((_request, response) => {
    response.writeHead(404, { 'Content-Length': '0' });
    response.end();
  });
  server.on('upgrade', (request, socket, head) => {
    if (!(socket instanceof Socket)) {
      socket.destroy();
      return;
    }
    if (connections.size >= 4) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const connection = acceptWebSocket(request, socket, head);
    if (!connection) return;
    connections.add(connection);
    new GatewaySession(connection, provider);
    const sessionClose = connection.onClose;
    connection.onClose = () => {
      sessionClose();
      connections.delete(connection);
    };
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  let closing: Promise<void> | null = null;
  return {
    url: 'ws://127.0.0.1:' + address.port + '/asr',
    close: () => {
      if (closing) return closing;
      for (const connection of connections) connection.close(1001, 'gateway stopped');
      closing = new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
      return closing;
    },
  };
}
