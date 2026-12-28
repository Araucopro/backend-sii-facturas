import { randomUUID } from 'node:crypto';
import { Invoice, InvoiceStatus } from '../../domain/dte/entities/invoice.entity.js';
import { FiscalValidationError } from '../../domain/dte/errors/fiscal-domain.error.js';
import { TransmissionRepository } from '../../domain/dte/ports/invoice.repository.js';
import { CertificateRepository } from '../../domain/certificate/ports/certificate.repository.js';
import { NoActiveCertificateError } from '../../domain/certificate/errors/certificate-domain.error.js';
import { SiiError, SiiSubmissionError } from '../../domain/sii/errors/sii-domain.error.js';
import { create } from 'xmlbuilder2';
import { child, field } from '../../infrastructure/xml/signed-dte-query-data.js';
import { clientResponse } from '../transmission-context.js';
import type { RecoveryGuard } from '../../domain/dte/values/transmission.js';
import { resolveCaratulaResolucion } from '../../domain/sii/values/certification-caratula.js';
import { CreateEnvioDteUseCase } from './create-envio-dte.use-case.js';
import { SubmitEnvioDteUseCase } from './submit-envio-dte.use-case.js';
import { findNonLatin1CodePoint } from '../../infrastructure/xml/xml-encoding.js';
import { findXmlFragments } from '../../infrastructure/xml/xml-fragments.js';

export class TransmitPersistedInvoice {
  constructor(
    private readonly invoices: TransmissionRepository,
    private readonly certificates: CertificateRepository,
    private readonly create: CreateEnvioDteUseCase,
    private readonly submit: SubmitEnvioDteUseCase
  ) {}

  async execute(
    invoice: Invoice, resolution?: { fchResol: string; nroResol: number }, recovery?: RecoveryGuard
  ) {
    const { tenantId, environment, signedDteXml, folio } = invoice;
    if (!environment || !folio || !signedDteXml || invoice.trackId != null ||
        (invoice.estado !== InvoiceStatus.PERSISTED && !(recovery && invoice.estado === InvoiceStatus.UNKNOWN)) ||
        (!recovery && (invoice.envioDteXml != null || invoice.transmissionStage)) ||
        (recovery && (!recovery.reconciliation.authorized || recovery.reconciliation.result !== 'NOT_RECEIVED'))) {
      throw new FiscalValidationError('El documento no está disponible para transmisión');
    }
    const attemptId = randomUUID();
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const transition = this.invoices.transition.bind(this.invoices, invoice, attemptId);
    await transition({ stage: 'PREPARING', recovery });
    const response = clientResponse.getStore();
    response?.once('finish', () => {
      void this.invoices.recordClientStatus?.(invoice, attemptId, response.statusCode)
        .catch(() => console.warn('No se pudo registrar el estado HTTP del intento', attemptId));
    });

    let started = false;
    let result;
    try {
      if (invoice.estado === InvoiceStatus.UNKNOWN) invoice.resumeClaimedTransmission();
      const certificate = await this.certificates.findActiveCertificate(tenantId);
      if (!certificate) throw new NoActiveCertificateError(tenantId);
      const rutSender = certificate.rutTitular;
      const envioDteXml = invoice.envioDteXml ?? (await this.create.execute({
        tenantId, invoices: [invoice], rutEnvia: rutSender.toCanonical(),
        ...(resolution ?? resolveCaratulaResolucion(environment, invoice.emisor)), environment, validateXsd: true
      })).envioDteXml;
      assertLiteralEnvelope(signedDteXml, envioDteXml);
      if (!invoice.envioDteXml) {
        invoice.attachEnvioDte(envioDteXml);
        await transition({ stage: 'READY' });
      } else {
        const set = child(create(envioDteXml).root(), 'SetDTE');
        if (field(child(set, 'Caratula'), 'RutEnvia') !== rutSender.toCanonical()) {
          throw new FiscalValidationError('El remitente guardado no coincide con el certificado activo');
        }
      }
      result = await this.submit.execute({
        tenantId, invoices: [invoice], envioDteXml, rutSender, environment,
        beforeSend: async () => {
          await transition({ stage: 'SENDING' });
          started = true;
        }
      });
    } catch (error) {
      if (started && (invoice.estado as InvoiceStatus) !== InvoiceStatus.UNKNOWN) invoice.markUnknown();
      const rejection = error instanceof SiiSubmissionError && error.status;
      await transition({
        stage: !started ? 'FAILED' : rejection ? 'UPLOAD_REJECTED' : 'UNCERTAIN',
        rawResponse: error instanceof SiiSubmissionError ? error.rawResponse : undefined,
        reason: error instanceof SiiError || error instanceof FiscalValidationError ? error.constructor.name : 'Error',
        transport: error instanceof SiiError ? error.transport : undefined,
        durationMs: elapsed()
      });
      throw error;
    }
    // Si falla el acuse local, SENDING sigue bloqueado hasta una conciliación explícita.
    await transition({ stage: 'SUBMITTED', trackId: result.trackId, rawResponse: result.rawResponse,
      durationMs: elapsed(), transport: result.transport });
    return { invoice, folio, trackId: result.trackId, estado: invoice.estado, isDuplicate: false };
  }
}

export function assertLiteralEnvelope(signedDteXml: string, envioDteXml: string) {
  const [inner, extra] = findXmlFragments(envioDteXml, 'EnvioDTE/SetDTE/DTE');
  const [source] = findXmlFragments(signedDteXml, 'DTE');
  if (!inner || extra || !source || findNonLatin1CodePoint(envioDteXml) !== undefined ||
      envioDteXml.slice(inner.start, inner.end) !== signedDteXml.slice(source.start, source.end)) {
    throw new FiscalValidationError('El sobre no conserva literalmente el DTE firmado ISO-8859-1');
  }
}
