import { EventEmitter } from 'node:events';
import type { request } from 'node:https';
import { describe, it, expect, vi } from 'vitest';
import { DteUploadTransport, defaultTimeouts, siiTimeouts } from './dte-upload-transport.js';

type Failure = 'CONNECT' | 'WRITE' | 'HEADERS' | 'BODY' | 'TIMEOUT_CONNECT' |
  'TIMEOUT_TLS' | 'TIMEOUT_RESPONSE' | 'REUSED' | 'BAD_TLS' | 'NONE';

function upload(scenario: Failure) {
  const data = new FormData();
  const xml = Buffer.from('<EnvioDTE>Ñuñoa</EnvioDTE>', 'latin1');
  data.append('archivo', new Blob([xml]), 'envio.xml');
  const end = vi.fn();
  const destroy = vi.fn();
  const mock = vi.fn((_url: string, _options: unknown, onResponse: (res: EventEmitter) => void) => {
    const req = Object.assign(new EventEmitter(), { end, destroy, reusedSocket: scenario === 'REUSED' });
    const socket = Object.assign(new EventEmitter(), { authorized: scenario !== 'BAD_TLS' });
    const reset = () => req.emit('error', Object.assign(new Error('Cookie: TOKEN=privado'), {
      code: 'ECONNRESET', syscall: 'read'
    }));
    queueMicrotask(() => {
      req.emit('socket', socket);
      if (scenario === 'CONNECT') return reset();
      if (scenario === 'TIMEOUT_CONNECT') return;
      socket.emit('connect');
      if (scenario === 'TIMEOUT_TLS') return;
      socket.emit('secureConnect');
      if (!end.mock.calls.length) return;
      if (scenario === 'WRITE') return reset();
      req.emit('finish');
      if (scenario === 'HEADERS') return reset();
      if (scenario === 'TIMEOUT_RESPONSE') return;
      const response = Object.assign(new EventEmitter(), { statusCode: 200, complete: scenario === 'NONE' });
      onResponse(response);
      response.emit('data', Buffer.from('<RECEPCIONDTE/>'));
      if (scenario === 'BODY') response.emit('aborted');
      response.emit('end');
    });
    return req;
  });
  const transport = new DteUploadTransport({
    ...defaultTimeouts, connectMs: 25, tlsMs: 25, responseMs: 25
  }, mock as unknown as typeof request);
  const send = () => transport.post('https://test.invalid/DTEUpload', data, { Cookie: 'TOKEN=test' });
  return { send, mock, end, destroy, xml };
}

describe('HTTPS exclusivo del POST fiscal', () => {
  it.each(['CONNECT', 'WRITE', 'HEADERS', 'BODY'] as const)('ECONNRESET en %s sin repetir', async phase => {
    const { send, mock, end, destroy } = upload(phase);
    const result = await send().catch(error => error);
    expect(result.transport).toMatchObject({ phase, errorCode: 'ECONNRESET', reusedSocket: false,
      localWriteFinished: phase === 'HEADERS' || phase === 'BODY' });
    expect(JSON.stringify(result) + result.message).not.toContain('privado');
    expect(end).toHaveBeenCalledTimes(phase === 'CONNECT' ? 0 : 1);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledOnce();
  });
  it.each([['TIMEOUT_CONNECT', 'CONNECT'], ['TIMEOUT_TLS', 'TLS'], ['TIMEOUT_RESPONSE', 'HEADERS']] as const)(
    'aplica el límite de %s', async (scenario, phase) => {
      const { send, mock } = upload(scenario);
      await expect(send()).rejects.toMatchObject({ transport: { phase, errorCode: 'ETIMEDOUT' } });
      expect(mock).toHaveBeenCalledOnce();
    });
  it.each(['BAD_TLS', 'REUSED'] as const)('impide escribir con %s', async phase => {
    const { send, end } = upload(phase);
    await expect(send()).rejects.toThrow();
    expect(end).not.toHaveBeenCalled();
  });
  it('cada POST crea su conexión y conserva longitud, cookie, boundary y octetos latinos', async () => {
    const { send, end, mock, xml } = upload('NONE');
    for (let i = 0; i < 2; i++) {
      const result = await send();
      const payload = end.mock.calls[i][0] as Buffer;
      expect(result.transport).toMatchObject({ phase: 'COMPLETE', httpStatus: 200, bodyBytes: payload.length });
      expect(mock.mock.calls[i][1]).toMatchObject({ agent: false, rejectUnauthorized: true, method: 'POST',
        headers: { Connection: 'close', Cookie: 'TOKEN=test', 'Content-Length': payload.length,
          'Content-Type': expect.stringContaining('multipart/form-data; boundary=') } });
      expect(payload.includes(xml)).toBe(true);
    }
    expect(mock).toHaveBeenCalledTimes(2);
  });
  it('rechaza configuración de tiempo inválida', () => {
    expect(() => siiTimeouts(() => '0')).toThrow();
    expect(siiTimeouts(() => undefined).limits).toEqual(defaultTimeouts);
  });
});
