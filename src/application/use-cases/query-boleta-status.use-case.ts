import type { BoletaEstado, BoletaRepository } from '../../domain/dte/ports/boleta.repository.js';
import { FiscalValidationError } from '../../domain/dte/errors/fiscal-domain.error.js';
import { NoActiveCertificateError } from '../../domain/certificate/errors/certificate-domain.error.js';
import type { CertificateRepository } from '../../domain/certificate/ports/certificate.repository.js';
import { configuredCafEnvironment } from '../../domain/folio/caf-environment.js';
import type { SiiBoletaPort } from '../../infrastructure/sii/sii-boleta.gateway.js';

const ENVIO_RECHAZADO = ['RCH', 'RCO', 'RFR', 'RSC', 'RCT'];

interface Estadistica {
  aceptados?: number;
  rechazados?: number;
  reparos?: number;
}

export class QueryBoletaStatusUseCase {
  constructor(
    private readonly boletas: BoletaRepository,
    private readonly certificates: CertificateRepository,
    private readonly sii: SiiBoletaPort
  ) {}

  public async execute(tenantId: string, tipoDte: number, folio: number) {
    const environment = configuredCafEnvironment();
    const record = await this.boletas.findByFolio(tenantId, environment, tipoDte, folio);
    if (!record?.rutEmisor) {
      throw new FiscalValidationError('No existe una boleta emitida con ese tipo y folio');
    }
    const certificate = await this.certificates.findActiveCertificate(tenantId);
    if (!certificate) throw new NoActiveCertificateError(tenantId);
    const token = await this.sii.getToken(tenantId, environment, certificate);

    const envio = record.trackId
      ? await this.sii.queryEnvio(environment, token, record.rutEmisor, record.trackId)
      : undefined;
    const documento = await this.sii.queryBoleta({
      environment, token, rutEmisor: record.rutEmisor, tipoDte, folio,
      rutReceptor: record.rutReceptor!, monto: record.totales!.montoTotal,
      fechaEmision: record.fechaEmision!
    });

    const estado = QueryBoletaStatusUseCase.resolve(envio, documento);
    // Una consulta negativa o intermedia nunca libera un envío incierto.
    if (estado && record.estado !== estado &&
        await this.boletas.update(record, ['SENDING', 'UNCERTAIN', 'SUBMITTED', 'ACCEPTED'], { estado })) {
      record.estado = estado;
    }
    return { tipoDte, folio, estado: record.estado, trackId: record.trackId, envio, documento };
  }

  private static resolve(
    envio: Record<string, unknown> | undefined, documento: Record<string, unknown>
  ): BoletaEstado | undefined {
    const estadoEnvio = String(envio?.estado ?? '');
    if (ENVIO_RECHAZADO.includes(estadoEnvio)) return 'REJECTED';
    if (estadoEnvio === 'EPR') {
      const stats = (envio!.estadistica ?? []) as Estadistica[];
      const total = (key: keyof Estadistica) => stats.reduce((sum, row) => sum + Number(row[key] ?? 0), 0);
      if (total('rechazados') > 0) return 'REJECTED';
      if (total('reparos') > 0) return 'ACCEPTED_WITH_REPAIRS';
      if (total('aceptados') > 0) return 'ACCEPTED';
    }
    return documento.codigo === 'DOK' ? 'ACCEPTED' : undefined;
  }
}
