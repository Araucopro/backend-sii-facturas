import { create } from 'xmlbuilder2';
import { Invoice, InvoiceStatus } from '../../domain/dte/entities/invoice.entity.js';
import { FiscalValidationError } from '../../domain/dte/errors/fiscal-domain.error.js';
import type { CancellationRepository } from '../../domain/dte/ports/cancellation.repository.js';
import type { RecoveryRepository } from '../../domain/dte/ports/invoice.repository.js';
import { TipoDte } from '../../domain/dte/values/dte-type.vo.js';
import type { Reconciliation, XmlHashes } from '../../domain/dte/values/transmission.js';
import { configuredCafEnvironment, cafKeyPattern } from '../../domain/folio/caf-environment.js';
import type { SiiDteStatusResult, SiiEnvironment } from '../../domain/sii/values/sii-domain.types.js';
import { EnvioDteBuilder } from '../../infrastructure/xml/envio-dte-builder.js';
import { XsdValidator } from '../../infrastructure/xml/xsd-validator.js';
import { child, field, isNamed, readCancellationDate, verifySignedNote,
  verifyExemptCancellation } from '../../infrastructure/xml/signed-dte-query-data.js';
import { xmlHashes } from '../transmission-context.js';
import type { QueryDteStatusUseCase } from './query-dte-status.use-case.js';
import { assertLiteralEnvelope, TransmitPersistedInvoice } from './transmit-persisted-invoice.js';

export interface RecoveryRequest {
  tenantId: string;
  environment: SiiEnvironment;
  tipoDte: number;
  folio: number;
  idempotencyKey: string | null;
  updatedAt: Date;
  attemptId: string | null;
  hashes: XmlHashes;
  expectedTotal: number;
  originalFolio?: number;
  originalTrackId?: string;
  authorization?: {
    action: 'TRANSMIT_ONCE';
    operator: string;
    historyCheckedAt: Date;
    historyHasNoUpload: true;
    previousWorkerStopped: true;
  };
}

function block(message: string): never {
  throw new FiscalValidationError(message);
}

// Solo una respuesta inequívoca permite avanzar. Se contrasta con el XML interno
// para no depender del primer valor que encuentre el parser SOAP.
export function classifyDiagnostic(d: SiiDteStatusResult): Reconciliation['result'] {
  if (!d.RESP_HDR || !d.RESP_BODY || /<!DOCTYPE/i.test(d.rawResponse)) return 'REVIEW';
  const root = create(d.rawResponse).root();
  const header = child(root, 'RESP_HDR');
  const body = child(root, 'RESP_BODY');
  const values = (name: string) => root.filter(n => isNamed(n, name), false, true)
    .map(n => n.node.textContent?.trim());
  if (!isNamed(root, 'RESPUESTA') || !header || !body ||
      values('RESP_HDR').length !== 1 || values('RESP_BODY').length !== 1 ||
      values('ESTADO').length !== 2 || values('RECIBIDO').length !== 1 ||
      field(header, 'ESTADO') !== '0' || field(body, 'ESTADO') !== d.ESTADO ||
      field(body, 'RECIBIDO') !== d.RECIBIDO) return 'REVIEW';
  const tracks = values('TRACKID');
  if (d.ESTADO === 'FAU' && d.RECIBIDO === 'NO' && !tracks.length && d.TRACKID === null) return 'NOT_RECEIVED';
  if (d.ESTADO === 'DOK' && d.RECIBIDO === 'SI' && tracks.length === 1 &&
      d.TRACKID && /^0*[1-9]\d*$/.test(d.TRACKID) && field(body, 'TRACKID') === d.TRACKID) return 'TRACK_RECOVERED';
  return 'REVIEW';
}

// No se invoca desde el POST comercial ni desde un temporizador.
export class RecoverTransmissionUseCase {
  constructor(
    private readonly invoices: RecoveryRepository,
    private readonly cancellations: Pick<CancellationRepository, 'find'>,
    private readonly diagnostic: Pick<QueryDteStatusUseCase, 'executeForRecovery'>,
    private readonly transmitter: TransmitPersistedInvoice,
    private readonly maximumUploadMs: number
  ) {}

  private async snapshot(r: RecoveryRequest) {
    const { tenantId, environment, tipoDte, folio } = r;
    if (!tenantId || typeof tenantId !== 'string' || environment !== configuredCafEnvironment() ||
        process.env.SII_ENVIRONMENT !== environment || !Number.isSafeInteger(folio) || folio < 1) {
      block('Identidad o ambiente de recuperación inválido');
    }
    const inv = await this.invoices.findByFolio(tenantId, TipoDte.of(tipoDte), folio, environment);
    if (!inv || inv.tenantId !== tenantId || inv.environment !== environment ||
        inv.folio !== folio || inv.tipoDte.code !== tipoDte || !inv.signedDteXml || !inv.tedXml ||
        (inv.idempotencyKey ?? null) !== r.idempotencyKey || inv.updatedAt?.getTime() !== r.updatedAt.getTime() ||
        (inv.transmission?.attemptId ?? null) !== r.attemptId || inv.totales.getTotalClp() !== r.expectedTotal) {
      block('La operación guardada no coincide con la recuperación autorizada');
    }
    const stage = inv.transmissionStage;
    if (inv.estado === InvoiceStatus.REJECTED || stage === 'UPLOAD_REJECTED') block('Rechazo: revisión fiscal obligatoria');
    if (![InvoiceStatus.PERSISTED, InvoiceStatus.UNKNOWN, InvoiceStatus.SUBMITTED].includes(inv.estado)) {
      block('Documento resuelto o no recuperable');
    }
    if (inv.trackId != null) {
      if (!/^0*[1-9]\d*$/.test(inv.trackId)) block('Track ID inválido');
    } else if (inv.estado === InvoiceStatus.UNKNOWN ? stage !== 'UNCERTAIN' || !inv.envioDteXml :
      inv.estado !== InvoiceStatus.PERSISTED || (stage && !['PREPARING', 'FAILED', 'READY', 'SENDING'].includes(stage)) ||
      ((stage === 'READY' || stage === 'SENDING') && !inv.envioDteXml)) {
      block('Estado y etapa incompatibles');
    }
    const hashes = xmlHashes(inv);
    if (hashes.signedDteXml !== r.hashes.signedDteXml || hashes.tedXml !== r.hashes.tedXml ||
        hashes.envioDteXml !== r.hashes.envioDteXml || !inv.signedDteXml.includes(inv.tedXml)) {
      block('Las huellas del documento, TED o sobre no coinciden');
    }
    const data = await verifySignedNote(inv.signedDteXml, folio, tipoDte, environment);
    if (Number(data.montoDte) !== r.expectedTotal ||
        inv.emisor.rut.toCanonical() !== data.rutEmpresa + '-' + data.dvEmpresa ||
        inv.receptor.rut.toCanonical() !== data.rutReceptor + '-' + data.dvReceptor) block('Datos fiscales inconsistentes');
    if (inv.envioDteXml != null) {
      assertLiteralEnvelope(inv.signedDteXml, inv.envioDteXml);
      if (!(await XsdValidator.validateEnvioDte(inv.envioDteXml)).isValid) block('XSD del sobre inválido');
      EnvioDteBuilder.validateSignatures(inv.envioDteXml, ['F' + folio + 'T' + tipoDte]);
      readCancellationDate(inv);
    }
    if (inv.tipoDte.isNote()) await this.checkReference(inv, r);
    return inv;
  }

  private async checkReference(inv: Invoice, r: RecoveryRequest) {
    const { tenantId, environment } = r;
    const ref = inv.referencia;
    if (!ref || !inv.tipoDte.canCancel(ref.tpoDocRef) || ref.codRef !== 1 ||
        ref.folioRef !== r.originalFolio || !r.originalTrackId) block('Referencia incompatible');
    const original = await this.invoices.findByFolio(tenantId, TipoDte.of(ref.tpoDocRef), ref.folioRef);
    const record = await this.cancellations.find({ tenantId, environment, tipoDte: ref.tpoDocRef, folio: ref.folioRef });
    const doc = child(create(inv.signedDteXml!).root(), 'Documento');
    const refs = doc?.filter(n => isNamed(n, 'Referencia')) ?? [];
    if (!original || original.estado !== InvoiceStatus.ACCEPTED || original.trackId !== r.originalTrackId ||
        original.tenantId !== tenantId || original.folio !== ref.folioRef || original.tipoDte.code !== ref.tpoDocRef ||
        (original.environment && original.environment !== environment) ||
        !cafKeyPattern(environment).test(original.signedDteXml ?? '') || readCancellationDate(original) !== ref.fchRef ||
        original.emisor.rut.toCanonical() !== inv.emisor.rut.toCanonical() ||
        original.receptor.rut.toCanonical() !== inv.receptor.rut.toCanonical() ||
        original.totales.getTotalClp() !== r.expectedTotal || original.totales.getIvaClp() !== inv.totales.getIvaClp() ||
        original.totales.getExentoClp() !== inv.totales.getExentoClp() || original.totales.getNetoClp() !== inv.totales.getNetoClp() ||
        !record || record.tenantId !== tenantId || record.environment !== environment || record.tipoDte !== ref.tpoDocRef ||
        record.folio !== ref.folioRef || record.idempotencyKey !== r.idempotencyKey || record.razonRef !== ref.razonRef ||
        (record.folioNota != null && record.folioNota !== r.folio) || refs.length !== 1 ||
        field(refs[0], 'TpoDocRef') !== String(ref.tpoDocRef) || field(refs[0], 'FolioRef') !== String(ref.folioRef) ||
        field(refs[0], 'FchRef') !== ref.fchRef || field(refs[0], 'CodRef') !== '1' ||
        field(refs[0], 'RazonRef') !== ref.razonRef) block('El origen o la anulación no coinciden');
    if (ref.tpoDocRef === 34 && environment === 'CERTIFICATION') await verifyExemptCancellation(inv, original);
  }

  async execute(request: RecoveryRequest) {
    const invoice = await this.snapshot(request);
    const authorization = request.authorization;
    const audit: Reconciliation = { at: new Date(), result: 'REVIEW', attemptId: request.attemptId ?? undefined };
    if (invoice.trackId) {
      await this.invoices.reconcile(invoice, { ...audit, result: 'TRACK_KNOWN', trackId: invoice.trackId });
      return { outcome: 'TRACK_KNOWN', trackId: invoice.trackId, invoice };
    }
    if (authorization) {
      const checked = authorization.historyCheckedAt.getTime();
      if (authorization.action !== 'TRANSMIT_ONCE' || authorization.historyHasNoUpload !== true ||
          authorization.previousWorkerStopped !== true || typeof authorization.operator !== 'string' ||
          !/^[\w.-]{1,64}$/.test(authorization.operator) ||
          !Number.isFinite(checked) || checked < request.updatedAt.getTime() ||
          checked > Date.now() || Date.now() - checked > 15 * 60_000 ||
          (invoice.transmissionStage === 'SENDING' && (!invoice.transmission?.startedAt ||
            checked - invoice.transmission.startedAt.getTime() <= this.maximumUploadMs))) {
        block('Falta autorización vigente, verificación del historial o detención del intento anterior');
      }
      audit.historyCheckedAt = authorization.historyCheckedAt;
      audit.operator = authorization.operator;
    }
    let diagnostic: SiiDteStatusResult;
    try {
      diagnostic = await this.diagnostic.executeForRecovery({
        tenantId: request.tenantId, environment: request.environment, tipoDte: request.tipoDte,
        folio: request.folio, signedDteXml: invoice.signedDteXml, envioDteXml: invoice.envioDteXml
      });
      audit.result = classifyDiagnostic(diagnostic);
    } catch (error) {
      await this.invoices.reconcile(invoice, { ...audit, result: 'QUERY_FAILED' });
      throw error;
    }
    if (audit.result === 'TRACK_RECOVERED') audit.trackId = diagnostic.TRACKID!;
    if (!authorization || audit.result !== 'NOT_RECEIVED') {
      await this.invoices.reconcile(invoice, audit);
      if (audit.result === 'REVIEW') block('Consulta previa ambigua. No transmitir');
      return { outcome: audit.result, trackId: audit.trackId, invoice };
    }
    const current = await this.snapshot(request);
    if (current.trackId || current.estado !== invoice.estado || current.transmissionStage !== invoice.transmissionStage ||
        Date.now() - authorization.historyCheckedAt.getTime() > 15 * 60_000) block('Cambió el intento o venció la autorización');
    const submitted = await this.transmitter.execute(current, undefined, {
      updatedAt: request.updatedAt, reconciliation: { ...audit, authorized: true }
    });
    return { outcome: 'SUBMITTED', ...submitted };
  }
}
