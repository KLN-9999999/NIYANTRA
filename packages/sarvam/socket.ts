import { check, connectFailure, Failure, rejection, sanitized, type Operation } from './runtime';

export interface Peer {
  readonly closed: boolean;
  send(packet: object): void;
  finish(error?: Failure): void;
}

interface Protocol {
  maxPayload: number;
  idleMs: number;
  open?(peer: Peer): void;
  message(peer: Peer, value: unknown): void;
}

export function stream(op: Operation, url: string, protocol: Protocol): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = op.transport.socket(url, op.headers, protocol.maxPayload);
    let opened = false;
    let closed = false;
    const abort = () => finish(new Failure('cancelled'));

    function finish(error?: Failure) {
      if (closed) return;
      closed = true; // Invalidate callbacks before closing, even on synchronous reentry.
      op.signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
      if (error) socket.terminate(); // Discard any queued sends, including unsent PCM.
      else socket.close();
    }

    const peer: Peer = {
      get closed() { return closed; },
      finish,
      send(packet) {
        if (closed) return;
        op.guard();
        const data = JSON.stringify(packet);
        check(socket.bufferedAmount + Buffer.byteLength(data) <= 96 * 1024, 'limit');
        socket.send(data, error => {
          if (error) finish(new Failure('network'));
        });
      },
    };

    function handle(callback: () => void) {
      if (closed) return;
      try {
        op.guard();
        callback();
      } catch (error) {
        finish(sanitized(error));
      }
    }

    socket.on('unexpected-response', (_request, response) => {
      finish(rejection(response.statusCode, response.headers['retry-after'], op.now()));
      response.destroy();
    });
    socket.on('error', error => finish(opened ? new Failure('network') : connectFailure(error)));
    socket.on('close', () => finish(new Failure('network'))); // Premature, even for a normal close code.
    socket.on('open', () => handle(() => {
      check(!opened);
      opened = true;
      op.deadline(20_000); // session.begin or first synthesized audio
      protocol.open?.(peer);
    }));
    socket.on('message', (data, binary) => handle(() => {
      check(opened && !binary && Buffer.isBuffer(data));
      check(data.length <= protocol.maxPayload, 'limit');
      op.deadline(protocol.idleMs);
      protocol.message(peer, JSON.parse(data.toString('utf8')));
    }));
    op.signal.addEventListener('abort', abort, { once: true });
    if (op.signal.aborted) abort();
  });
}
