import { request as httpsRequest } from 'node:https';
import type { ClientRequest } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { SiiConnectionError, SiiError, SiiInvalidResponseError, SiiTimeoutError } from '../../domain/sii/errors/sii-domain.error.js';
import type { TransportEvidence } from '../../domain/sii/values/sii-domain.types.js';

export interface UploadTimeouts {
  connectMs: number;
  tlsMs: number;
  responseMs: number;
  totalMs: number;
}
export const defaultTimeouts: UploadTimeouts = {
  connectMs: 10000, tlsMs: 15000, responseMs: 60000, totalMs: 90000
};

export function siiTimeouts(get: (key: string) => unknown) {
  return {
    timeoutMs: milliseconds(get('SII_TIMEOUT_MS'), 30000),
    limits: {
      connectMs: milliseconds(get('SII_UPLOAD_CONNECT_MS'), defaultTimeouts.connectMs),
      tlsMs: milliseconds(get('SII_UPLOAD_TLS_MS'), defaultTimeouts.tlsMs),
      responseMs: milliseconds(get('SII_UPLOAD_RESPONSE_MS'), defaultTimeouts.responseMs),
      totalMs: milliseconds(get('SII_UPLOAD_TOTAL_MS'), defaultTimeouts.totalMs)
    }
  };
}

export function milliseconds(value: unknown, fallback: number): number {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 2147483647) throw new Error('Timeout SII inválido');
  return n;
}

// Solo metadatos de sistema. No copiar mensajes arbitrarios, headers, cuerpos ni URLs.
export function networkError(error: unknown, evidence: TransportEvidence): SiiError {
  if (error instanceof SiiError) {
    error.transport ??= { ...evidence };
    return error;
  }
  const outer = error instanceof Error ? error : new Error();
  const inner = (outer.cause ?? outer) as NodeJS.ErrnoException;
  const code = typeof inner?.code === 'string' && /^(E[A-Z0-9_]{2,48}|UND_ERR_[A-Z_]+|CERT_[A-Z_]+)$/.test(inner.code)
    ? inner.code : outer.name === 'TimeoutError' ? 'ETIMEDOUT' : 'NETWORK_ERROR';
  const syscall = ['read','write','connect','getaddrinfo'].includes(inner?.syscall ?? '') ? inner.syscall : undefined;
  const timeout = /TIMEOUT|TIMEDOUT/.test(code);
  const cause = [syscall, code].filter(Boolean).join(' ');
  const result = timeout ? new SiiTimeoutError(cause) : new SiiConnectionError(cause);
  result.transport = { ...evidence, errorCode: code, syscall, cause };
  return result;
}

export interface UploadResponse {
  status: number;
  text: string;
  transport: TransportEvidence;
}
export interface UploadTransport {
  post(url: string, data: FormData, headers: Record<string, string>): Promise<UploadResponse>;
}

export class DteUploadTransport implements UploadTransport {
  constructor(
    private readonly limits: UploadTimeouts = defaultTimeouts,
    private readonly request: typeof httpsRequest = httpsRequest
  ) {}

  async post(url: string, data: FormData, headers: Record<string, string>): Promise<UploadResponse> {
    // Request se utiliza únicamente como serializador multipart. No llama a fetch.
    const encoded = new Request(url, { method: 'POST', body: data });
    const payload = Buffer.from(await encoded.arrayBuffer());
    const evidence: TransportEvidence = { phase: 'CONNECT', bodyBytes: payload.length, localWriteFinished: false };
    return new Promise((resolve, reject) => {
      let req: ClientRequest | undefined;
      let timer: NodeJS.Timeout;
      let done = false;
      const clear = () => {
        done = true;
        clearTimeout(timer);
        clearTimeout(total);
      };
      const fail = (cause: unknown) => {
        if (done) return;
        clear();
        reject(networkError(cause, evidence));
        req?.destroy();
      };
      const expire = () => fail(Object.assign(new Error(), { code: 'ETIMEDOUT' }));
      const total = setTimeout(expire, this.limits.totalMs);
      const arm = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(expire, ms);
      };
      arm(this.limits.connectMs);
      try {
        req = this.request(url, {
          method: 'POST', agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.2',
          headers: { ...headers, Connection: 'close', 'Content-Type': encoded.headers.get('content-type')!,
            'Content-Length': payload.length }
        }, response => {
          if (done) return;
          evidence.phase = 'BODY';
          evidence.httpStatus = response.statusCode;
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('error', fail);
          response.once('aborted', () => fail(Object.assign(new Error(), { code: 'ECONNRESET', syscall: 'read' })));
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > 1024 * 1024) return fail(new SiiInvalidResponseError('Respuesta de carga demasiado grande'));
            chunks.push(chunk);
          });
          response.once('end', () => {
            if (done) return;
            if (!response.complete) return fail(new SiiInvalidResponseError('Respuesta HTTP incompleta'));
            clear();
            evidence.phase = 'COMPLETE';
            resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), transport: evidence });
          });
        });
        req.on('error', fail);
        req.once('finish', () => {
          if (done) return;
          evidence.localWriteFinished = true;
          if (evidence.phase === 'WRITE') evidence.phase = 'HEADERS';
        });
        req.once('socket', socket => {
          if (done) return;
          evidence.reusedSocket = req!.reusedSocket;
          const tls = socket as TLSSocket;
          tls.once('connect', () => {
            if (done) return;
            evidence.phase = 'TLS';
            arm(this.limits.tlsMs);
          });
          tls.once('secureConnect', () => {
            if (done) return;
            if (!tls.authorized || req!.reusedSocket) return fail(new SiiConnectionError('Socket TLS no autorizado'));
            evidence.phase = 'WRITE';
            arm(this.limits.responseMs);
            try { req!.end(payload); } catch (error) { fail(error); }
          });
        });
      } catch (error) {
        fail(error);
      }
    });
  }
}
