import { request } from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import WebSocket, { type RawData } from 'ws';

// Internal seams for deterministic tests. The public client accepts neither
// endpoints nor transport options. Neither transport follows redirects.
export interface Clock {
  now(): number;
  random(): number;
  after(ms: number, callback: () => void): () => void;
}

export const clock: Clock = {
  now: () => performance.timeOrigin + performance.now(),
  random: Math.random,
  after(ms, callback) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

export interface Post {
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  connected(): void;
}

export interface Reply extends AsyncIterable<Uint8Array> {
  readonly statusCode?: number | undefined;
  readonly headers: IncomingMessage['headers'];
  destroy(): void;
}

export interface Socket {
  readonly bufferedAmount: number;
  on(event: 'open', callback: () => void): void;
  on(event: 'message', callback: (data: RawData, binary: boolean) => void): void;
  on(event: 'error', callback: (error: Error) => void): void;
  on(event: 'close', callback: (code: number) => void): void;
  on(event: 'unexpected-response', callback: (req: ClientRequest, res: IncomingMessage) => void): void;
  send(data: string, callback: (error?: Error) => void): void;
  close(): void;
  terminate(): void;
}

export interface Transport {
  post(options: Post): Promise<Reply>;
  socket(url: string, headers: Record<string, string>, maxPayload: number): Socket;
}

export const nodeTransport: Transport = {
  post({ body, headers, signal, connected }) {
    return new Promise((resolve, reject) => {
      const req = request('https://api.sarvam.ai/v2/chat/completions', {
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(body) },
        signal,
      }, resolve);
      req.once('error', reject);
      req.once('socket', socket => {
        if (req.reusedSocket) connected();
        else socket.once('secureConnect', connected);
      });
      req.end(body);
    });
  },
  socket(url, headers, maxPayload) {
    return new WebSocket(url, {
      headers,
      maxPayload,
      followRedirects: false,
      perMessageDeflate: false,
    });
  },
};
