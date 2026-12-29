import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { GenerateBoletaUseCase } from './generate-boleta.use-case.js';
import { IssueBoletaUseCase } from './issue-boleta.use-case.js';
import { QueryBoletaStatusUseCase } from './query-boleta-status.use-case.js';
import type { CreateBoletaProps } from '../../domain/dte/entities/boleta.entity.js';
import type { BoletaRecord, BoletaRepository } from '../../domain/dte/ports/boleta.repository.js';
import { Issuer } from '../../domain/dte/entities/issuer.entity.js';
import { TipoDte } from '../../domain/dte/values/dte-type.vo.js';
import { Money } from '../../domain/shared/money.vo.js';
import { Rut } from '../../domain/shared/rut.vo.js';
import { Caf } from '../../domain/folio/entities/caf.entity.js';
import { DigitalCertificate } from '../../domain/certificate/values/digital-certificate.vo.js';
import { CafXmlParser } from '../../infrastructure/caf/caf-xml-parser.js';
import { createEphemeralCertificate } from '../../infrastructure/crypto/test-cert-helper.js';
import { SiiSeedSigner } from '../../infrastructure/crypto/sii-seed-signer.js';
import {
  BoletaNotReceivedError,
  SiiBoletaGateway,
  type SiiBoletaPort
} from '../../infrastructure/sii/sii-boleta.gateway.js';

const RUT = '76123456-0';
const keys = crypto.generateKeyPairSync('rsa', {
  modulusLength: 1024,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
});
const jwk = crypto.createPublicKey(keys.publicKey).export({ format: 'jwk' });
const b64 = (value: string) => Buffer.from(value, 'base64url').toString('base64');
// CAF sintético, sin firma del SII ni valor tributario.
const caf = Caf.create({
  tenantId: 'tenant-test',
  ...CafXmlParser.parse(
    `<AUTORIZACION><CAF version="1.0"><DA><RE>${RUT}</RE><RS>EMISOR SINTETICO</RS><TD>39</TD>` +
    `<RNG><D>1</D><H>100</H></RNG><FA>2026-12-01</FA><RSAPK><M>${b64(jwk.n!)}</M><E>${b64(jwk.e!)}</E></RSAPK>` +
    `<IDK>100</IDK></DA><FRMA algoritmo="SHA1withRSA">U0lOVEVUSUNP</FRMA></CAF>` +
    `<RSASK>${keys.privateKey}</RSASK></AUTORIZACION>`
  )
});
const ephemeral = createEphemeralCertificate('secret', '11111111-1');
const certificate = DigitalCertificate.create({
  certificatePem: ephemeral.certificatePem, privateKeyPem: ephemeral.privateKeyPem,
  rutTitular: Rut.of('11111111-1'),
  validFrom: new Date(Date.now() - 60_000), validTo: new Date(Date.now() + 86_400_000)
});

const input = (): CreateBoletaProps => ({
  tenantId: 'tenant-test', tipoDte: TipoDte.of(39), environment: 'CERTIFICATION',
  fechaEmision: new Date('2026-12-29T12:00:00Z'),
  emisor: Issuer.create({
    rut: Rut.of(RUT), razonSocial: 'Emisor SpA', giro: 'Comercio', actividadEconomica: 471100,
    direccion: 'Calle 1', comuna: 'Santiago', fchResol: '2026-09-01'
  }),
  items: [{
    linea: 1, nombre: 'Producto', cantidad: Money.fromInteger(1), precioUnitario: Money.fromInteger(11900)
  }],
  modalidadPrecio: 'BRUTO', rutProveedorSoftware: Rut.of(RUT), valorUf: '35000'
});

class MemoryBoletas implements BoletaRepository {
  records: BoletaRecord[] = [];
  async reserve(record: BoletaRecord) {
    const existing = await this.findByKey(record.tenantId, record.environment, record.idempotencyKey);
    if (existing) return { record: existing, created: false };
    this.records.push({ ...record });
    return { record: { ...record }, created: true };
  }
  async findByKey(_t: string, _e: string, key: string) {
    const found = this.records.find((r) => r.idempotencyKey === key);
    return found ? { ...found } : null;
  }
  async findByFolio(_t: string, _e: string, tipoDte: number, folio: number) {
    const found = this.records.find((r) => r.tipoDte === tipoDte && r.folio === folio);
    return found ? { ...found } : null;
  }
  async update(record: BoletaRecord, expected: readonly string[], changes: Partial<BoletaRecord>) {
    const found = this.records.find((r) => r.idempotencyKey === record.idempotencyKey);
    if (!found || !expected.includes(found.estado)) return false;
    Object.assign(found, changes);
    return true;
  }
}

const setup = () => {
  const boletas = new MemoryBoletas();
  const allocateNextFolio = vi.fn().mockResolvedValue({ folio: 1, caf });
  const certificates = { findActiveCertificate: vi.fn().mockResolvedValue(certificate) } as never;
  const sii = {
    getToken: vi.fn().mockResolvedValue('TOKEN'),
    upload: vi.fn().mockResolvedValue({ trackId: '123456789012345', rawResponse: '{}' }),
    queryEnvio: vi.fn(),
    queryBoleta: vi.fn()
  } satisfies SiiBoletaPort;
  const generator = new GenerateBoletaUseCase({ allocateNextFolio } as never, certificates);
  return {
    boletas, sii, allocateNextFolio,
    issue: new IssueBoletaUseCase(boletas, certificates, generator, sii),
    query: new QueryBoletaStatusUseCase(boletas, certificates, sii)
  };
};

describe('IssueBoletaUseCase', () => {
  it('guarda el XML firmado antes de enviar y no repite folio ni POST con la misma clave', async () => {
    const { issue, sii, boletas, allocateNextFolio } = setup();
    sii.upload.mockImplementation(async () => {
      expect(boletas.records[0]).toMatchObject({ estado: 'SENDING', folio: 1 });
      expect(boletas.records[0].envioBoletaXml).toContain('<EnvioBOLETA');
      return { trackId: '123456789012345', rawResponse: '{}' };
    });
    const first = await issue.execute(input(), 'clave', { a: 1 });
    const second = await issue.execute(input(), 'clave', { a: 1 });
    expect(first.record).toMatchObject({ estado: 'SUBMITTED', trackId: '123456789012345' });
    expect(second.isDuplicate).toBe(true);
    expect(sii.upload).toHaveBeenCalledTimes(1);
    expect(allocateNextFolio).toHaveBeenCalledTimes(1);
    await expect(issue.execute(input(), 'clave', { a: 2 })).rejects.toThrow('otra boleta');
  });

  it('exige clave y no la consume si la boleta es inválida', async () => {
    const { issue, boletas, allocateNextFolio } = setup();
    await expect(issue.execute(input(), undefined, {})).rejects.toThrow('idempotency-key');
    await expect(issue.execute({ ...input(), modalidadPrecio: undefined }, 'clave', {})).rejects.toThrow();
    expect(boletas.records).toHaveLength(0);
    expect(allocateNextFolio).not.toHaveBeenCalled();
  });

  it('bloquea el reenvío de un envío incierto hasta que el SII confirma', async () => {
    const { issue, query, sii, boletas } = setup();
    sii.upload.mockRejectedValue(new Error('timeout'));
    await expect(issue.execute(input(), 'clave', {})).rejects.toThrow('timeout');
    expect(boletas.records[0].estado).toBe('UNCERTAIN');
    await expect(issue.send('tenant-test', 39, 1)).rejects.toThrow('no está disponible');

    sii.queryBoleta.mockResolvedValue({ codigo: 'FAU' });
    expect((await query.execute('tenant-test', 39, 1)).estado).toBe('UNCERTAIN');
    sii.queryBoleta.mockResolvedValue({ codigo: 'DOK' });
    expect((await query.execute('tenant-test', 39, 1)).estado).toBe('ACCEPTED');
    expect(sii.upload).toHaveBeenCalledTimes(1);
  });

  it('permite enviar el mismo sobre cuando consta que no fue recibido', async () => {
    const { issue, sii, boletas, allocateNextFolio } = setup();
    sii.upload.mockRejectedValueOnce(new BoletaNotReceivedError('HTTP 401', '401'));
    await expect(issue.execute(input(), 'clave', {})).rejects.toThrow('401');
    const { envioBoletaXml, estado } = boletas.records[0];
    expect(estado).toBe('FAILED');
    expect((await issue.send('tenant-test', 39, 1)).estado).toBe('SUBMITTED');
    expect(sii.upload.mock.calls[1][0].xml).toBe(envioBoletaXml);
    expect(allocateNextFolio).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ aceptados: 1 }, 'ACCEPTED'],
    [{ reparos: 1 }, 'ACCEPTED_WITH_REPAIRS'],
    [{ rechazados: 1 }, 'REJECTED']
  ])('interpreta la estadística %o', async (estadistica, esperado) => {
    const { issue, query, sii } = setup();
    await issue.execute(input(), 'clave', {});
    sii.queryEnvio.mockResolvedValue({ estado: 'EPR', estadistica: [estadistica] });
    sii.queryBoleta.mockResolvedValue({ codigo: 'DOK' });
    expect((await query.execute('tenant-test', 39, 1)).estado).toBe(esperado);
  });
});

describe('SiiBoletaGateway', () => {
  it('firma getToken como en el ejemplo oficial', () => {
    const signed = SiiSeedSigner.sign('030530912644', certificate, { emptyUri: true });
    expect(signed).toContain('<Reference URI="">');
    expect(signed).toContain('<DigestValue>l2s9BqLppHaWo+w1Al1J5SsYScs=</DigestValue>');
    expect(SiiSeedSigner.verify(signed)).toBe(true);
  });

  const answers = () => vi.fn(async (url: string) => new Response(
    url.endsWith('.semilla') ? '<SII:RESPUESTA><SEMILLA>0305</SEMILLA></SII:RESPUESTA>'
      : url.endsWith('.token') ? '<SII:RESPUESTA><ESTADO>00</ESTADO><TOKEN>ABC123</TOKEN></SII:RESPUESTA>'
        : '{"codigo":"DOK"}'
  ));

  it('usa los servidores de certificación, cachea el token y envía el multipart documentado', async () => {
    const http = answers();
    const post = vi.fn().mockResolvedValue({
      status: 200, text: '{"trackid": 123456789012345, "estado": "REC"}', transport: {}
    });
    const gateway = new SiiBoletaGateway({ post }, http as never);
    const token = await gateway.getToken('t', 'CERTIFICATION', certificate);
    await gateway.getToken('t', 'CERTIFICATION', certificate);
    expect(token).toBe('ABC123');
    expect(http.mock.calls.map(([url]) => url)).toEqual([
      'https://apicert.sii.cl/recursos/v1/boleta.electronica.semilla',
      'https://apicert.sii.cl/recursos/v1/boleta.electronica.token'
    ]);

    const result = await gateway.upload({
      tenantId: 't', environment: 'CERTIFICATION', token, rutSender: Rut.of('11111111-1'),
      rutCompany: Rut.of(RUT), fileName: 'envio.xml', xml: '<a>ñ</a>'
    });
    expect(result.trackId).toBe('123456789012345');
    const [url, form, headers] = post.mock.calls[0];
    expect(url).toBe('https://pangal.sii.cl/recursos/v1/boleta.electronica.envio');
    expect([...form.keys()]).toEqual(['rutSender', 'dvSender', 'rutCompany', 'dvCompany', 'archivo']);
    expect(headers.Cookie).toBe('TOKEN=ABC123');
    expect((await form.get('archivo').arrayBuffer()).byteLength).toBe(8);
  });

  it.each([[401, true], [500, false], [200, false]])(
    'HTTP %i sin acuse: no recibido = %s', async (status, notReceived) => {
      const post = vi.fn().mockResolvedValue({ status, text: 'error', transport: {} });
      const gateway = new SiiBoletaGateway({ post });
      const error = await gateway.upload({
        tenantId: 't', environment: 'CERTIFICATION', token: 'x', rutSender: Rut.of('11111111-1'),
        rutCompany: Rut.of(RUT), fileName: 'e.xml', xml: '<a/>'
      }).catch((e) => e);
      expect(error instanceof BoletaNotReceivedError).toBe(notReceived);
    }
  );

  it('consulta la boleta con receptor, monto y fecha', async () => {
    const http = answers();
    await new SiiBoletaGateway(undefined, http as never).queryBoleta({
      environment: 'PRODUCTION', token: 'x', rutEmisor: RUT, tipoDte: 39, folio: 7,
      rutReceptor: '66666666-6', monto: 11900, fechaEmision: '2026-12-29'
    });
    expect(http.mock.calls[0][0]).toBe(
      'https://api.sii.cl/recursos/v1/boleta.electronica/76123456-0-39-7/estado' +
      '?rut_receptor=66666666&dv_receptor=6&monto=11900&fechaEmision=29-12-2026'
    );
  });
});
