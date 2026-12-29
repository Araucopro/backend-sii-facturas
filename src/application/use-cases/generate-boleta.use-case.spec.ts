import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SignedXml } from 'xml-crypto';
import { GenerateBoletaUseCase } from './generate-boleta.use-case.js';
import type { CreateBoletaProps } from '../../domain/dte/entities/boleta.entity.js';
import { Issuer } from '../../domain/dte/entities/issuer.entity.js';
import { TipoDte } from '../../domain/dte/values/dte-type.vo.js';
import { Money } from '../../domain/shared/money.vo.js';
import { Rut } from '../../domain/shared/rut.vo.js';
import { Caf } from '../../domain/folio/entities/caf.entity.js';
import { DigitalCertificate } from '../../domain/certificate/values/digital-certificate.vo.js';
import { CafXmlParser } from '../../infrastructure/caf/caf-xml-parser.js';
import { createEphemeralCertificate } from '../../infrastructure/crypto/test-cert-helper.js';
import { DteSigner } from '../../infrastructure/crypto/dte-signer.js';
import { TedSigner } from '../../infrastructure/crypto/ted-signer.js';
import { EnvioDteBuilder } from '../../infrastructure/xml/envio-dte-builder.js';
import { findXmlFragments } from '../../infrastructure/xml/xml-fragments.js';
import { XsdValidator } from '../../infrastructure/xml/xsd-validator.js';
import { IssueBoletaDto } from '../../modules/dte/dto/issue-boleta.dto.js';

const RUT_EMISOR = '76123456-0';
const cafKeys = crypto.generateKeyPairSync('rsa', {
  modulusLength: 1024,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
});
const jwk = crypto.createPublicKey(cafKeys.publicKey).export({ format: 'jwk' });
const b64 = (value: string) => Buffer.from(value, 'base64url').toString('base64');

// CAF sintético: estructura válida, sin firma del SII y sin valor tributario.
const cafAuthorization = (tipo: number) =>
  `<AUTORIZACION><CAF version="1.0"><DA><RE>${RUT_EMISOR}</RE><RS>EMISOR SINTETICO DE PRUEBA</RS>` +
  `<TD>${tipo}</TD><RNG><D>1</D><H>100</H></RNG><FA>2026-12-01</FA>` +
  `<RSAPK><M>${b64(jwk.n!)}</M><E>${b64(jwk.e!)}</E></RSAPK><IDK>100</IDK></DA>` +
  `<FRMA algoritmo="SHA1withRSA">U0lOVEVUSUNP</FRMA></CAF>` +
  `<RSASK>${cafKeys.privateKey}</RSASK></AUTORIZACION>`;

const testCaf = (tipo: number): Caf => {
  const parsed = CafXmlParser.parse(cafAuthorization(tipo));
  return Caf.create({ tenantId: 'tenant-test', activo: true, ...parsed });
};

const ephemeral = createEphemeralCertificate('secret', '11111111-1');
const certificate = DigitalCertificate.create({
  tenantId: 'tenant-test',
  certificatePem: ephemeral.certificatePem,
  privateKeyPem: ephemeral.privateKeyPem,
  rutTitular: Rut.of('11111111-1'),
  validFrom: new Date(Date.now() - 60_000),
  validTo: new Date(Date.now() + 86_400_000)
});

const line = (
  linea: number, precio: number, extra: Partial<CreateBoletaProps['items'][number]> = {}
): CreateBoletaProps['items'][number] => ({
  linea,
  nombre: `Producto de prueba ${linea}`,
  cantidad: Money.fromInteger(1),
  precioUnitario: Money.fromInteger(precio),
  ...extra
});

const input = (overrides: Partial<CreateBoletaProps> = {}): CreateBoletaProps => ({
  tenantId: 'tenant-test',
  tipoDte: TipoDte.of(39),
  environment: 'CERTIFICATION',
  fechaEmision: new Date('2026-12-29T12:00:00Z'),
  emisor: Issuer.create({
    rut: Rut.of(RUT_EMISOR),
    razonSocial: 'Emisor de Prueba SpA',
    giro: 'Venta al por menor',
    actividadEconomica: 471100,
    direccion: 'Calle Prueba 123',
    comuna: 'Santiago',
    fchResol: '2026-12-01'
  }),
  items: [line(1, 11900)],
  modalidadPrecio: 'BRUTO',
  rutProveedorSoftware: Rut.of(RUT_EMISOR),
  valorUf: '40000',
  ...overrides
});

const setup = () => {
  let folio = 0;
  const allocateNextFolio = vi.fn(async (_tenant: string, tipo: TipoDte) => ({
    folio: ++folio, caf: testCaf(tipo.code)
  }));
  const findActiveCertificate = vi.fn().mockResolvedValue(certificate);
  const useCase = new GenerateBoletaUseCase(
    { allocateNextFolio } as never, { findActiveCertificate } as never
  );
  return { useCase, allocateNextFolio, findActiveCertificate };
};

const tag = (xml: string, name: string) => xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1];

const verifySignature = (xml: string, signaturePath: string) => {
  const [fragment] = findXmlFragments(xml, signaturePath);
  const signed = new SignedXml({ getCertFromKeyInfo: SignedXml.getCertFromKeyInfo });
  signed.idAttributes = ['ID'];
  signed.loadSignature(xml.slice(fragment.start, fragment.end));
  return signed.checkSignature(xml);
};

describe('GenerateBoletaUseCase', () => {
  const cases = [
    {
      name: 'DTE39-bruto', props: input(),
      expected: { MntNeto: '10000', IVA: '1900', MntExe: undefined, MntTotal: '11900', IndMntNeto: undefined }
    },
    {
      name: 'DTE39-mixto',
      props: input({ items: [line(1, 11900), line(2, 2000, { esExento: true })] }),
      expected: { MntNeto: '10000', IVA: '1900', MntExe: '2000', MntTotal: '13900', IndMntNeto: undefined }
    },
    {
      name: 'DTE39-neto', props: input({ items: [line(1, 10000)], modalidadPrecio: 'NETO' }),
      expected: { MntNeto: '10000', IVA: '1900', MntExe: undefined, MntTotal: '11900', IndMntNeto: '2' }
    },
    {
      name: 'DTE41-exento',
      props: input({
        tipoDte: TipoDte.of(41), modalidadPrecio: undefined,
        items: [line(1, 10000, { esExento: true })]
      }),
      expected: { MntNeto: undefined, IVA: undefined, MntExe: '10000', MntTotal: '10000', IndMntNeto: undefined }
    }
  ];

  it.each(cases)('genera, firma y valida $name', async ({ name, props, expected }) => {
    const { useCase } = setup();
    const result = await useCase.execute(props);
    const { signedDteXml, envioBoletaXml } = result;

    for (const [field, value] of Object.entries(expected)) {
      expect(tag(signedDteXml, field), field).toBe(value);
    }
    expect(tag(signedDteXml, 'RUTRecep')).toBe('66666666-6');
    expect(tag(signedDteXml, 'MNT')).toBe(expected.MntTotal);
    expect(signedDteXml).not.toContain('<TasaIVA>');

    // El CAF viaja literal dentro del timbre y el timbre verifica con su clave.
    expect(signedDteXml).toContain(testCaf(props.tipoDte.code).cafXml);
    const [ted] = signedDteXml.match(/<TED[\s\S]*<\/TED>/)!;
    expect(TedSigner.verify(ted, cafKeys.publicKey)).toBe(true);

    // Bytes ISO-8859-1: firmas del documento extraído literalmente y del SetDTE.
    const transmitted = Buffer.from(envioBoletaXml, 'latin1').toString('latin1');
    const [dte] = findXmlFragments(transmitted, 'EnvioBOLETA/SetDTE/DTE');
    const extracted = transmitted.slice(dte.start, dte.end);
    expect(extracted).toBe(signedDteXml.replace(/^<\?xml[^>]*\?>\n/, ''));
    expect(verifySignature(extracted, 'DTE/Signature')).toBe(true);
    expect(EnvioDteBuilder.verify(transmitted, 'EnvioBOLETA')).toBe(true);
    expect((await XsdValidator.validateBoleta(signedDteXml)).errors).toEqual([]);
    expect((await XsdValidator.validateEnvioBoleta(envioBoletaXml)).errors).toEqual([]);

    // Cualquier alteración invalida ambas firmas.
    const tampered = transmitted.replace('Producto de prueba 1</NmbItem>', 'Producto alterado</NmbItem>');
    expect(EnvioDteBuilder.verify(tampered, 'EnvioBOLETA')).toBe(false);
    expect(DteSigner.verify(signedDteXml.replace('<MntTotal>', '<MntTotal>9'))).toBe(false);

    const outputDir = process.env.BOLETA_XML_DIR;
    if (outputDir) {
      fs.mkdirSync(outputDir, { recursive: true });
      fs.writeFileSync(path.join(outputDir, `${name}.xml`), signedDteXml, 'latin1');
      fs.writeFileSync(path.join(outputDir, `EnvioBOLETA-${name}.xml`), envioBoletaXml, 'latin1');
    }
  });

  it('calcula descuentos y cantidades fraccionarias en pesos enteros', async () => {
    const { useCase } = setup();
    const { signedDteXml } = await useCase.execute(input({
      valorUf: '100000', // mantiene la venta bajo 135 UF
      items: [
        line(1, 999, { cantidad: Money.fromDecimal('1.5') }), // 1498,5 -> 1499
        line(2, 10_000_000, { descuentoPct: 33.33, descuentoMonto: Money.zero() }),
        line(3, 1000, { descuentoMonto: Money.fromInteger(100) })
      ]
    }));
    expect([...signedDteXml.matchAll(/<MontoItem>(\d+)</g)].map(([, v]) => v))
      .toEqual(['1499', '6667000', '900']);
    expect(signedDteXml).toContain('<DescuentoPct>33.33</DescuentoPct>');
    expect(signedDteXml).toContain('<DescuentoMonto>3333000</DescuentoMonto>');
    expect(signedDteXml).toContain('<QtyItem>1.5</QtyItem>');
    expect(tag(signedDteXml, 'MntTotal')).toBe('6669399');
    expect(tag(signedDteXml, 'MntNeto')).toBe('5604537');
  });

  it('respeta el total cobrado cuando 19 % del neto no cuadra', async () => {
    const { useCase } = setup();
    const { boleta } = await useCase.execute(input({ items: [line(1, 9999)] }));
    expect(boleta.totales).toMatchObject({ montoNeto: 8403, montoIva: 1596, montoTotal: 9999 });
  });

  it('exige identificación solo sobre 135 UF y la emite con caracteres ISO-8859-1', async () => {
    const { useCase } = setup();
    // 135 UF x 40.000 = 5.400.000: el límite exacto no exige identificación.
    await expect(useCase.execute(input({ items: [line(1, 5_400_000)] }))).resolves.toBeDefined();
    const nombre = 'Peña Muñoz & Cía <Ñandú> '.padEnd(100, 'ñ');
    const result = await useCase.execute(input({
      items: [line(1, 5_400_001, { nombre: 'Ñ'.repeat(80) })],
      receptor: { rut: Rut.of('11111111-1'), razonSocial: nombre },
      medioPago: 3
    }));
    expect(tag(result.signedDteXml, 'MedioPago')).toBe('3');
    expect(result.signedDteXml).toContain('<RznSocRecep>Peña Muñoz &amp; Cía &lt;Ñandú&gt;');
  });

  const over = { items: [line(1, 5_400_001)] };
  const identified = { rut: Rut.of('11111111-1'), razonSocial: 'Cliente Prueba' };

  it.each<[string, Partial<CreateBoletaProps>]>([
    ['sobre 135 UF sin identificación', over],
    ['sobre 135 UF sin medio de pago', { ...over, receptor: identified }],
    ['sobre 135 UF sin nombre', { ...over, receptor: { rut: identified.rut }, medioPago: 1 }],
    ['sobre 135 UF con RUT genérico', { ...over, receptor: { razonSocial: 'Cliente' }, medioPago: 1 }],
    ['UF inválida', { valorUf: '0' }],
    ['39 sin modalidad', { modalidadPrecio: undefined }],
    ['39 totalmente exenta', { items: [line(1, 100, { esExento: true })] }],
    ['41 con modalidad', { tipoDte: TipoDte.of(41), items: [line(1, 100, { esExento: true })] }],
    ['41 con línea afecta', { tipoDte: TipoDte.of(41), modalidadPrecio: undefined }],
    ['factura como boleta', { tipoDte: TipoDte.of(33) }],
    ['precio cero', { items: [line(1, 0)] }],
    ['descuento total de la venta', { items: [line(1, 100, { descuentoPct: 100 })] }],
    ['descuento contradictorio', { items: [line(1, 1000, { descuentoPct: 10, descuentoMonto: Money.fromInteger(1) })] }],
    ['descuento con 3 decimales', { items: [line(1, 1000, { descuentoPct: 1.234 })] }],
    ['descuento con fracción de peso', { items: [line(1, 1000, { descuentoMonto: Money.fromDecimal('0.5') })] }],
    ['líneas duplicadas', { items: [line(1, 100), line(1, 100)] }],
    ['carácter fuera de ISO-8859-1', { items: [line(1, 100, { nombre: 'Café €' })] }],
    ['carácter de control', { items: [line(1, 100, { nombre: 'a\u0001b' })] }],
    ['ciudad del emisor demasiado larga', { emisor: Issuer.create({ ...input().emisor, ciudad: 'x'.repeat(21) }) }],
    ['emisor sin resolución', { emisor: Issuer.create({ ...input().emisor, fchResol: undefined }) }],
    ['medio de pago inválido', { medioPago: 9 }],
    ['fecha inválida', { fechaEmision: new Date('x') }]
  ])('rechaza %s sin reservar folio', async (_name, overrides) => {
    const { useCase, allocateNextFolio } = setup();
    await expect(useCase.execute(input(overrides))).rejects.toThrow();
    expect(allocateNextFolio).not.toHaveBeenCalled();
  });

  it('no reserva folio sin certificado vigente', async () => {
    const { useCase, allocateNextFolio, findActiveCertificate } = setup();
    findActiveCertificate.mockResolvedValue(null);
    await expect(useCase.execute(input())).rejects.toThrow();
    expect(allocateNextFolio).not.toHaveBeenCalled();
  });

  it('rechaza un CAF de otro tipo', async () => {
    const { useCase, allocateNextFolio } = setup();
    allocateNextFolio.mockResolvedValueOnce({ folio: 1, caf: testCaf(41) });
    await expect(useCase.execute(input())).rejects.toThrow('CAF');
  });
});

describe('IssueBoletaDto', () => {
  const errorsFor = async (body: object) =>
    (await validate(plainToInstance(IssueBoletaDto, body))).map((error) => error.property);
  const items = [{ linea: 1, nombre: 'Prueba', cantidad: 1, precioUnitario: 100 }];

  it('exige modalidad explícita en 39 y no en 41', async () => {
    expect(await errorsFor({ tipoDte: 39, items })).toContain('modalidadPrecio');
    expect(await errorsFor({ tipoDte: 39, modalidadPrecio: 'BRUTO', items })).toEqual([]);
    expect(await errorsFor({ tipoDte: 41, items })).toEqual([]);
  });

  it('rechaza tipos de factura', async () => {
    expect(await errorsFor({ tipoDte: 33, items })).toContain('tipoDte');
  });
});
