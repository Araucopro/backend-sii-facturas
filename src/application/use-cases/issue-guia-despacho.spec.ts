import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { IssueInvoiceUseCase } from './issue-invoice.use-case.js';
import { StampInvoiceUseCase } from './stamp-invoice.use-case.js';
import { BuildDteXmlUseCase } from './build-dte-xml.use-case.js';
import { SignDteUseCase } from './sign-dte.use-case.js';
import { CreateEnvioDteUseCase } from './create-envio-dte.use-case.js';
import { Issuer } from '../../domain/dte/entities/issuer.entity.js';
import { Receiver } from '../../domain/dte/entities/receiver.entity.js';
import { InvoiceItem } from '../../domain/dte/entities/invoice-item.entity.js';
import type { Invoice } from '../../domain/dte/entities/invoice.entity.js';
import type { Despacho } from '../../domain/dte/values/despacho.js';
import { Money } from '../../domain/shared/money.vo.js';
import { Rut } from '../../domain/shared/rut.vo.js';
import { Caf } from '../../domain/folio/entities/caf.entity.js';
import { DigitalCertificate } from '../../domain/certificate/values/digital-certificate.vo.js';
import { CafXmlParser } from '../../infrastructure/caf/caf-xml-parser.js';
import { createEphemeralCertificate } from '../../infrastructure/crypto/test-cert-helper.js';
import { EnvioDteBuilder } from '../../infrastructure/xml/envio-dte-builder.js';
import { readVerifiedDteQueryData } from '../../infrastructure/xml/signed-dte-query-data.js';
import { IssueInvoiceDto } from '../../modules/dte/dto/issue-invoice.dto.js';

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
    `<AUTORIZACION><CAF version="1.0"><DA><RE>${RUT}</RE><RS>EMISOR SINTETICO</RS><TD>52</TD>` +
    `<RNG><D>1</D><H>100</H></RNG><FA>2026-12-01</FA><RSAPK><M>${b64(jwk.n!)}</M><E>${b64(jwk.e!)}</E></RSAPK>` +
    `<IDK>100</IDK></DA><FRMA algoritmo="SHA1withRSA">U0lOVEVUSUNP</FRMA></CAF>` +
    `<RSASK>${keys.privateKey}</RSASK></AUTORIZACION>`
  )
});
const cert = createEphemeralCertificate('secret', '11111111-1');
const certificate = DigitalCertificate.create({
  certificatePem: cert.certificatePem, privateKeyPem: cert.privateKeyPem,
  rutTitular: Rut.of('11111111-1'),
  validFrom: new Date(Date.now() - 60_000), validTo: new Date(Date.now() + 86_400_000)
});

const setup = () => {
  const allocateNextFolio = vi.fn().mockResolvedValue({ folio: 1, caf });
  const certificates = { findActiveCertificate: vi.fn().mockResolvedValue(certificate) };
  let saved: Invoice | undefined;
  const invoices = {
    findByIdempotencyKey: vi.fn().mockResolvedValue(null),
    save: vi.fn(async (invoice: Invoice) => { saved = invoice; }),
    transition: vi.fn()
  };
  const submit = {
    execute: vi.fn(async ({ invoices: [invoice], beforeSend }) => {
      await beforeSend();
      invoice.markSubmitted('123');
      return { trackId: '123' };
    })
  };
  const useCase = new IssueInvoiceUseCase(
    { allocateNextFolio } as never, certificates as never, invoices as never,
    new StampInvoiceUseCase(), new BuildDteXmlUseCase(), new SignDteUseCase(certificates as never),
    new CreateEnvioDteUseCase(certificates as never), submit as never
  );
  return { useCase, allocateNextFolio, saved: () => saved! };
};

const emisor = Issuer.create({
  rut: Rut.of(RUT), razonSocial: 'Emisor de Prueba SpA', giro: 'Comercio',
  actividadEconomica: 471100, direccion: 'Calle 1', comuna: 'Santiago', fchResol: '2026-09-01'
});
const receptor = Receiver.create({
  rut: Rut.of('55666777-2'), razonSocial: 'Cliente SpA', giro: 'Comercio',
  direccion: 'Calle 2', comuna: 'Santiago'
});
const item = (precio: number, esExento = false) => InvoiceItem.create({
  linea: 1, nombre: 'Producto', cantidad: Money.fromInteger(10),
  precioUnitario: Money.fromInteger(precio), esExento
});
const emit = (despacho: Despacho | undefined, items = [item(1000)], tipoDte = 52) => ({
  tenantId: 'tenant-test', tipoDte, emisor, receptor, items, despacho,
  environment: 'CERTIFICATION' as const
});

describe('Guía de despacho electrónica (DTE 52)', () => {
  it.each<[string, Despacho, ReturnType<typeof item>[], string, boolean]>([
    ['venta con transporte', {
      indTraslado: 1, tipoDespacho: 2,
      transporte: {
        patente: 'ABCD12', rutTransportista: '11111111-1', rutChofer: '11111111-1',
        nombreChofer: 'Chofer Prueba', dirDestino: 'Bodega 3', cmnaDestino: 'Maipú'
      }
    }, [item(1000)], '11900', true],
    ['traslado interno sin precios', { indTraslado: 5 }, [item(0)], '0', false],
    ['traslado exento', { indTraslado: 6 }, [item(100, true)], '1000', false]
  ])('emite %s con XSD válido', async (name, despacho, items, total, conPrecioAfecto) => {
    const { useCase, saved } = setup();
    const result = await useCase.execute(emit(despacho, items));
    const { signedDteXml, envioDteXml } = saved();

    expect(result.trackId).toBe('123');
    expect(signedDteXml).toContain('<TipoDTE>52</TipoDTE>');
    expect(signedDteXml).toContain(`<IndTraslado>${despacho.indTraslado}</IndTraslado>`);
    expect(signedDteXml).toContain(`<MntTotal>${total}</MntTotal>`);
    expect(signedDteXml!.includes('<MntNeto>')).toBe(conPrecioAfecto);
    expect(signedDteXml!.includes('<PrcItem>')).toBe(total !== '0');
    expect(EnvioDteBuilder.verify(envioDteXml!)).toBe(true);
    expect(envioDteXml).toContain('<TpoDTE>52</TpoDTE>');
    expect(() => readVerifiedDteQueryData(signedDteXml!, envioDteXml!, 52, 1)).not.toThrow();
    if (process.env.GUIA_XML_DIR) {
      fs.mkdirSync(process.env.GUIA_XML_DIR, { recursive: true });
      fs.writeFileSync(path.join(process.env.GUIA_XML_DIR, `${name.replace(/ /g, '-')}.xml`), envioDteXml!, 'latin1');
    }
  });

  it.each<[string, ReturnType<typeof emit>]>([
    ['sin indTraslado', emit(undefined)],
    ['venta sin montos', emit({ indTraslado: 1 }, [item(0)])],
    ['chofer incompleto', emit({ indTraslado: 1, transporte: { rutChofer: '11111111-1' } })],
    ['patente larga', emit({ indTraslado: 1, transporte: { patente: 'ABCDEFGHI' } })],
    ['despacho en factura', emit({ indTraslado: 1 }, [item(1000)], 33)]
  ])('rechaza %s sin reservar folio', async (_name, dto) => {
    const { useCase, allocateNextFolio } = setup();
    await expect(useCase.execute(dto)).rejects.toThrow();
    expect(allocateNextFolio).not.toHaveBeenCalled();
  });

  it('el DTO exige indTraslado solo en el 52', async () => {
    const errors = async (body: object) =>
      (await validate(plainToInstance(IssueInvoiceDto, body))).map((error) => error.property);
    const body = {
      receptor: { rut: '55666777-2', razonSocial: 'C', giro: 'G', direccion: 'D', comuna: 'S' },
      items: [{ linea: 1, nombre: 'P', cantidad: 1, precioUnitario: 1 }]
    };
    expect(await errors({ ...body, tipoDte: 52 })).toEqual(['indTraslado']);
    expect(await errors({ ...body, tipoDte: 52, indTraslado: 5 })).toEqual([]);
    expect(await errors({ ...body, tipoDte: 33 })).toEqual([]);
  });
});
