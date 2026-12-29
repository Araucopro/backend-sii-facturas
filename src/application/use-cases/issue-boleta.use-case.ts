import { createHash } from 'node:crypto';
import type { GenerateBoletaUseCase } from './generate-boleta.use-case.js';
import type { CreateBoletaProps } from '../../domain/dte/entities/boleta.entity.js';
import type { BoletaRecord, BoletaRepository } from '../../domain/dte/ports/boleta.repository.js';
import { FiscalValidationError } from '../../domain/dte/errors/fiscal-domain.error.js';
import { NoActiveCertificateError } from '../../domain/certificate/errors/certificate-domain.error.js';
import type { CertificateRepository } from '../../domain/certificate/ports/certificate.repository.js';
import { configuredCafEnvironment } from '../../domain/folio/caf-environment.js';
import { Rut } from '../../domain/shared/rut.vo.js';
import { formatSiiDate } from '../../infrastructure/xml/sii-timestamps.js';
import {
  BoletaNotReceivedError,
  type SiiBoletaPort
} from '../../infrastructure/sii/sii-boleta.gateway.js';

export interface IssueBoletaResult {
  record: BoletaRecord;
  isDuplicate: boolean;
}

export class IssueBoletaUseCase {
  constructor(
    private readonly boletas: BoletaRepository,
    private readonly certificates: CertificateRepository,
    private readonly generator: GenerateBoletaUseCase,
    private readonly sii: SiiBoletaPort
  ) {}

  /** `request` es la petición original: una clave no puede reutilizarse con otra. */
  public async execute(
    input: CreateBoletaProps, idempotencyKey: string | undefined, request: unknown
  ): Promise<IssueBoletaResult> {
    const key = idempotencyKey?.trim();
    if (!key) {
      throw new FiscalValidationError('La cabecera idempotency-key es obligatoria para boletas');
    }
    const environment = input.environment ?? configuredCafEnvironment();
    const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const replay = (record: BoletaRecord): IssueBoletaResult => {
      if (record.requestHash !== requestHash) {
        throw new FiscalValidationError('La Idempotency-Key ya corresponde a otra boleta');
      }
      return { record, isDuplicate: true };
    };
    const existing = await this.boletas.findByKey(input.tenantId, environment, key);
    if (existing) return replay(existing);

    const prepared = await this.generator.prepare({ ...input, environment });
    const reservation = await this.boletas.reserve({
      tenantId: input.tenantId, environment, idempotencyKey: key, requestHash,
      tipoDte: input.tipoDte.code, estado: 'RESERVED'
    });
    if (!reservation.created) return replay(reservation.record);
    const record = reservation.record;

    try {
      const { boleta, folio, signedDteXml, envioBoletaXml } = await this.generator.generate(prepared);
      const { montoNeto, montoExento, montoIva, montoTotal } = boleta.totales;
      await this.apply(record, ['RESERVED'], {
        estado: 'READY', folio, signedDteXml, envioBoletaXml,
        fechaEmision: formatSiiDate(boleta.fechaEmision),
        rutEmisor: boleta.emisor.rut.toCanonical(),
        rutReceptor: boleta.receptor.rut.toCanonical(),
        rutEnvia: prepared.certificate.rutTitular.toCanonical(),
        totales: { montoNeto, montoExento, montoIva, montoTotal }
      });
    } catch (error) {
      await this.apply(record, ['RESERVED'], { estado: 'FAILED', reason: (error as Error).message });
      throw error;
    }

    await this.transmit(record);
    return { record, isDuplicate: false };
  }

  /** Envío de una boleta guardada que consta como no recibida por el SII. */
  public async send(tenantId: string, tipoDte: number, folio: number): Promise<BoletaRecord> {
    const record = await this.boletas.findByFolio(tenantId, configuredCafEnvironment(), tipoDte, folio);
    if (!record?.envioBoletaXml || (record.estado !== 'READY' && record.estado !== 'FAILED')) {
      throw new FiscalValidationError('La boleta no está disponible para envío');
    }
    await this.transmit(record);
    return record;
  }

  private async transmit(record: BoletaRecord): Promise<void> {
    const certificate = await this.certificates.findActiveCertificate(record.tenantId);
    if (!certificate) throw new NoActiveCertificateError(record.tenantId);
    if (certificate.rutTitular.toCanonical() !== record.rutEnvia) {
      throw new FiscalValidationError('El remitente guardado no coincide con el certificado activo');
    }
    const token = await this.sii.getToken(record.tenantId, record.environment, certificate);
    // Transición atómica: dos operadores no pueden enviar la misma boleta.
    await this.apply(record, ['READY', 'FAILED'], { estado: 'SENDING' });
    try {
      const { trackId, rawResponse } = await this.sii.upload({
        tenantId: record.tenantId, environment: record.environment, token,
        rutSender: certificate.rutTitular, rutCompany: Rut.of(record.rutEmisor!),
        fileName: `EnvioBOLETA-${record.tipoDte}-${record.folio}.xml`,
        xml: record.envioBoletaXml!
      });
      // Una consulta concurrente pudo confirmar la recepción: no perder el Track ID.
      await this.apply(record, ['SENDING', 'ACCEPTED'], { estado: 'SUBMITTED', trackId, rawResponse });
    } catch (error) {
      await this.apply(record, ['SENDING'], {
        estado: error instanceof BoletaNotReceivedError ? 'FAILED' : 'UNCERTAIN',
        reason: (error as Error).message,
        rawResponse: (error as { rawResponse?: string }).rawResponse
      });
      throw error;
    }
  }

  private async apply(
    record: BoletaRecord, expected: BoletaRecord['estado'][], changes: Partial<BoletaRecord>
  ): Promise<void> {
    if (!await this.boletas.update(record, expected, changes)) {
      throw new FiscalValidationError('La boleta cambió de estado durante la operación');
    }
    Object.assign(record, changes);
  }
}
