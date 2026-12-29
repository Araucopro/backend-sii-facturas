import { Injectable, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import {
  TransmissionRepository,
  TransmissionStep,
  FindInvoicesFilters,
  PaginatedResult
} from '../../../domain/dte/ports/invoice.repository.js';
import {
  Invoice,
  InvoiceStatus
} from '../../../domain/dte/entities/invoice.entity.js';
import { TipoDte } from '../../../domain/dte/values/dte-type.vo.js';
import { Rut } from '../../../domain/shared/rut.vo.js';
import { Money } from '../../../domain/shared/money.vo.js';
import { Issuer } from '../../../domain/dte/entities/issuer.entity.js';
import { Receiver } from '../../../domain/dte/entities/receiver.entity.js';
import { InvoiceItem } from '../../../domain/dte/entities/invoice-item.entity.js';
import { InvoiceTotals } from '../../../domain/dte/values/invoice-totals.vo.js';
import { InvoiceDocument, getInvoiceModel } from './schemas/invoice.schema.js';
import { Model } from 'mongoose';
import { FiscalValidationError } from '../../../domain/dte/errors/fiscal-domain.error.js';
import type { Reconciliation } from '../../../domain/dte/values/transmission.js';
import { xmlHashes } from '../../../application/transmission-context.js';

@Injectable()
export class MongoInvoiceRepository implements TransmissionRepository {
  private readonly invoiceModel: Model<InvoiceDocument>;

  constructor(
    @Optional()
    @InjectModel('Invoice')
    customModel?: Model<InvoiceDocument>
  ) {
    this.invoiceModel = customModel ?? getInvoiceModel();
  }

  // Cada paso adquiere el siguiente permiso mediante una sola escritura condicional.
  // Nunca liberar por tiempo: tras SENDING la recepción puede ser desconocida.
  public async transition(invoice: Invoice, attemptId: string, step: TransmissionStep): Promise<void> {
    if (!invoice.environment || !invoice.folio || !invoice.signedDteXml || !attemptId) {
      throw new FiscalValidationError('Identidad de transmisión incompleta');
    }
    const filter: Record<string, unknown> = {
      tenantId: invoice.tenantId, tipoDte: invoice.tipoDte.code, folio: invoice.folio,
      environment: invoice.environment, idempotencyKey: invoice.idempotencyKey ?? null,
      signedDteXml: invoice.signedDteXml, estado: InvoiceStatus.PERSISTED, trackId: null
    };
    const now = new Date();
    const fields: Record<string, unknown> = {};
    const push: Record<string, unknown> = {};
    if (step.stage === 'PREPARING') {
      filter.transmission = { $exists: false };
      filter.envioDteXml = null;
      if (step.recovery) {
        const { updatedAt, reconciliation } = step.recovery;
        if (!reconciliation.authorized || reconciliation.result !== 'NOT_RECEIVED') {
          throw new FiscalValidationError('Falta autorización de recuperación');
        }
        Object.assign(filter, this.snapshot(invoice), { updatedAt });
        if (invoice.transmission) {
          delete filter.transmission;
          push.transmissionHistory = { ...invoice.transmission, hashes: xmlHashes(invoice) };
        }
        push.reconciliations = reconciliation;
        fields.estado = InvoiceStatus.PERSISTED;
      }
      fields.transmission = {
        attemptId, stage: invoice.envioDteXml ? 'READY' : step.stage,
        claimedAt: now, readyAt: invoice.envioDteXml ? now : undefined,
        requiresReconciliation: false, hashes: xmlHashes(invoice),
        reconciliation: step.recovery?.reconciliation
      };
    } else {
      if (!invoice.envioDteXml && step.stage !== 'FAILED') throw new FiscalValidationError('Falta el sobre firmado');
      filter['transmission.attemptId'] = attemptId;
      filter['transmission.stage'] = step.stage === 'FAILED' ? { $in: ['PREPARING', 'READY'] }
        : step.stage === 'READY' ? 'PREPARING' : step.stage === 'SENDING' ? 'READY' : 'SENDING';
      if (step.stage !== 'FAILED') filter.envioDteXml = step.stage === 'READY' ? null : invoice.envioDteXml;
      fields['transmission.stage'] = step.stage;
      if (step.stage === 'READY') {
        fields.envioDteXml = invoice.envioDteXml;
        fields['transmission.hashes'] = xmlHashes(invoice);
        fields['transmission.readyAt'] = now;
      } else if (step.stage === 'SENDING') {
        fields['transmission.startedAt'] = now;
        fields['transmission.requiresReconciliation'] = true;
      } else {
        fields['transmission.finishedAt'] = now;
        fields['transmission.durationMs'] = step.durationMs;
        fields['transmission.transport'] = step.transport;
        fields['transmission.rawResponse'] = step.rawResponse;
        if (step.stage === 'SUBMITTED') {
          fields.estado = InvoiceStatus.SUBMITTED;
          fields.trackId = step.trackId;
          fields['transmission.requiresReconciliation'] = false;
        } else {
          if (step.stage !== 'FAILED') fields.estado = InvoiceStatus.UNKNOWN;
          fields['transmission.reason'] = step.reason;
          fields['transmission.requiresReconciliation'] = true;
        }
      }
    }
    await this.commit(filter, fields, push);
  }

  private snapshot(invoice: Invoice) {
    return {
      tenantId: invoice.tenantId, environment: invoice.environment, tipoDte: invoice.tipoDte.code,
      folio: invoice.folio, updatedAt: invoice.updatedAt, estado: invoice.estado,
      trackId: invoice.trackId ?? null, idempotencyKey: invoice.idempotencyKey ?? null,
      signedDteXml: invoice.signedDteXml, envioDteXml: invoice.envioDteXml ?? null, tedXml: invoice.tedXml ?? null,
      ...(invoice.transmission ? {
        'transmission.attemptId': invoice.transmission.attemptId,
        'transmission.stage': invoice.transmission.stage
      } : { transmission: { $exists: false } })
    };
  }

  public async reconcile(invoice: Invoice, result: Reconciliation) {
    const fields: Record<string, unknown> = {};
    if (result.result === 'TRACK_RECOVERED') {
      fields.trackId = result.trackId;
      fields.estado = InvoiceStatus.SUBMITTED;
      if (invoice.transmission) {
        fields['transmission.stage'] = 'SUBMITTED';
        fields['transmission.requiresReconciliation'] = false;
        fields['transmission.reconciliation'] = result;
      }
    }
    await this.commit(this.snapshot(invoice), fields, { reconciliations: result });
  }

  public async recordClientStatus(invoice: Invoice, attemptId: string, status: number) {
    const scope = { tenantId: invoice.tenantId, environment: invoice.environment,
      tipoDte: invoice.tipoDte.code, folio: invoice.folio };
    const result = await this.invoiceModel.updateOne({ ...scope, 'transmission.attemptId': attemptId },
      { $set: { 'transmission.clientHttpStatus': status } });
    if (!result.matchedCount) {
      await this.invoiceModel.updateOne({ ...scope, 'transmissionHistory.attemptId': attemptId },
        { $set: { 'transmissionHistory.$.clientHttpStatus': status } }, { timestamps: false });
    }
  }

  private async commit(filter: Record<string, unknown>, fields: Record<string, unknown>, push: Record<string, unknown>) {
    const result = await this.invoiceModel.updateOne(filter, {
      $set: fields, ...(Object.keys(push).length ? { $push: push } : {})
    }, { upsert: false, writeConcern: { w: 'majority', j: true } });
    if (!result.acknowledged || result.modifiedCount !== 1) {
      throw new FiscalValidationError('Transmisión bloqueada: cambió el documento o el intento');
    }
  }

  public async save(invoice: Invoice): Promise<void> {
    const data = this.toDocumentData(invoice);

    // Los índices únicos impiden que una emisión concurrente sobrescriba un intento.
    if (invoice.estado === InvoiceStatus.PERSISTED) {
      await this.invoiceModel.create(data);
      return;
    }

    // Una consulta tardía no debe devolver una anulación ya resuelta al estado pendiente.
    if (invoice.estado === InvoiceStatus.ACCEPTED_WITH_REPAIRS) {
      if (!invoice.trackId || !invoice.folio) throw new FiscalValidationError('La conciliación requiere folio y Track ID');
      const result = await this.invoiceModel.updateOne({
        tenantId: invoice.tenantId, environment: invoice.environment ?? null,
        tipoDte: invoice.tipoDte.code, folio: invoice.folio, trackId: invoice.trackId,
        signedDteXml: invoice.signedDteXml, envioDteXml: invoice.envioDteXml, tedXml: invoice.tedXml,
        estado: { $in: [InvoiceStatus.UNKNOWN, InvoiceStatus.SUBMITTED,
          InvoiceStatus.ACCEPTED, InvoiceStatus.ACCEPTED_WITH_REPAIRS] }
      }, {
        $set: { estado: invoice.estado }, $unset: { glosaRechazo: 1 },
        $addToSet: { observaciones: { $each: data.observaciones ?? [] } }
      }, { writeConcern: { w: 'majority', j: true } });
      if (result.matchedCount !== 1) throw new FiscalValidationError('Cambió el estado fiscal o el Track ID');
      return;
    }
    if (invoice.tipoDte.isNote() || invoice.trackId) {
      await this.invoiceModel.updateOne({
        tenantId: invoice.tenantId, environment: invoice.environment,
        tipoDte: invoice.tipoDte.code, folio: invoice.folio, idempotencyKey: invoice.idempotencyKey,
        trackId: invoice.trackId,
        estado: { $nin: invoice.tipoDte.isNote()
          ? [InvoiceStatus.ACCEPTED, InvoiceStatus.REJECTED, InvoiceStatus.ACCEPTED_WITH_REPAIRS]
          : [InvoiceStatus.ACCEPTED_WITH_REPAIRS] }
      }, { $set: { estado: data.estado, glosaRechazo: data.glosaRechazo, observaciones: data.observaciones } });
      return;
    }

    if (invoice.idempotencyKey) {
      await this.invoiceModel.findOneAndUpdate(
        { tenantId: invoice.tenantId, tipoDte: invoice.tipoDte.code, idempotencyKey: invoice.idempotencyKey },
        { $set: data },
        { upsert: true, returnDocument: 'after' }
      );
      return;
    }

    if (invoice.folio !== undefined) {
      await this.invoiceModel.findOneAndUpdate(
        {
          tenantId: invoice.tenantId,
          tipoDte: invoice.tipoDte.code,
          folio: invoice.folio
        },
        { $set: data },
        { upsert: true, returnDocument: 'after' }
      );
      return;
    }

    await this.invoiceModel.create(data);
  }

  public async findByFolio(
    tenantId: string,
    tipoDte: TipoDte,
    folio: number,
    environment?: Invoice['environment']
  ): Promise<Invoice | null> {
    const doc = await this.invoiceModel
      .findOne({
        tenantId,
        tipoDte: tipoDte.code,
        ...(environment ? { environment } : {}),
        folio
      })
      .exec();

    return doc ? this.toDomain(doc) : null;
  }

  public async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string
  ): Promise<Invoice | null> {
    const doc = await this.invoiceModel
      .findOne({
        tenantId,
        idempotencyKey
      })
      .exec();

    return doc ? this.toDomain(doc) : null;
  }

  public async findMany(
    filters: FindInvoicesFilters
  ): Promise<PaginatedResult<Invoice>> {
    const page = Math.max(1, filters.page ?? 1);
    const limit = Math.max(1, Math.min(100, filters.limit ?? 20));
    const skip = (page - 1) * limit;

    const query: Record<string, unknown> = {
      tenantId: filters.tenantId
    };

    if (filters.tipoDte) {
      query.tipoDte = filters.tipoDte.code;
    }

    if (filters.estado) {
      query.estado = filters.estado;
    }

    if (filters.desde || filters.hasta) {
      const dateFilter: Record<string, Date> = {};
      if (filters.desde) {
        dateFilter.$gte = filters.desde;
      }
      if (filters.hasta) {
        dateFilter.$lte = filters.hasta;
      }
      query.fechaEmision = dateFilter;
    }

    const [docs, total] = await Promise.all([
      this.invoiceModel
        .find(query)
        .sort({ fechaEmision: -1, folio: -1 })
        .skip(skip)
        .limit(limit)
        .exec(),
      this.invoiceModel.countDocuments(query).exec()
    ]);

    return {
      items: docs.map((doc) => this.toDomain(doc)),
      total
    };
  }

  private toDocumentData(invoice: Invoice): Record<string, unknown> {
    return {
      tenantId: invoice.tenantId,
      tipoDte: invoice.tipoDte.code,
      environment: invoice.environment,
      referencia: invoice.referencia,
      despacho: invoice.despacho,
      folio: invoice.folio,
      fechaEmision: invoice.fechaEmision,
      emisor: {
        rut: invoice.emisor.rut.toCanonical(),
        razonSocial: invoice.emisor.razonSocial,
        giro: invoice.emisor.giro,
        actividadEconomica: invoice.emisor.actividadEconomica,
        direccion: invoice.emisor.direccion,
        comuna: invoice.emisor.comuna,
        ciudad: invoice.emisor.ciudad,
        correo: invoice.emisor.correo,
        telefono: invoice.emisor.telefono,
        fchResol: invoice.emisor.fchResol,
        nroResol: invoice.emisor.nroResol
      },
      receptor: {
        rut: invoice.receptor.rut.toCanonical(),
        razonSocial: invoice.receptor.razonSocial,
        giro: invoice.receptor.giro,
        direccion: invoice.receptor.direccion,
        comuna: invoice.receptor.comuna,
        ciudad: invoice.receptor.ciudad,
        correo: invoice.receptor.correo,
        contacto: invoice.receptor.contacto
      },
      items: invoice.items.map((item) => ({
        linea: item.linea,
        nombre: item.nombre,
        descripcion: item.descripcion,
        cantidad: item.cantidad.toDecimalString(6),
        precioUnitario: item.precioUnitario.toDecimalString(6),
        esExento: item.esExento,
        descuentoPct: item.descuentoPct,
        descuentoMonto: item.descuentoMonto.isZero()
          ? undefined
          : item.descuentoMonto.toDecimalString(6),
        currency: item.precioUnitario.currency
      })),
      totales: {
        montoNeto: invoice.totales.montoNeto.toDecimalString(6),
        montoExento: invoice.totales.montoExento.toDecimalString(6),
        tasaIva: invoice.totales.tasaIva,
        montoIva: invoice.totales.montoIva.toDecimalString(6),
        montoTotal: invoice.totales.montoTotal.toDecimalString(6),
        currency: invoice.totales.montoTotal.currency
      },
      estado: invoice.estado,
      idempotencyKey: invoice.idempotencyKey,
      tedXml: invoice.tedXml,
      dteXml: invoice.dteXml,
      signedDteXml: invoice.signedDteXml,
      envioDteXml: invoice.envioDteXml,
      trackId: invoice.trackId,
      glosaRechazo: invoice.glosaRechazo,
      observaciones: invoice.observaciones
        ? [...invoice.observaciones]
        : undefined
    };
  }

  private toDomain(doc: InvoiceDocument): Invoice {
    const emisor = Issuer.create({
      rut: Rut.of(doc.emisor.rut),
      razonSocial: doc.emisor.razonSocial,
      giro: doc.emisor.giro,
      actividadEconomica: doc.emisor.actividadEconomica,
      direccion: doc.emisor.direccion,
      comuna: doc.emisor.comuna,
      ciudad: doc.emisor.ciudad,
      correo: doc.emisor.correo,
      telefono: doc.emisor.telefono,
      fchResol: doc.emisor.fchResol,
      nroResol: doc.emisor.nroResol
    });

    const receptor = Receiver.create({
      rut: Rut.of(doc.receptor.rut),
      razonSocial: doc.receptor.razonSocial,
      giro: doc.receptor.giro,
      direccion: doc.receptor.direccion,
      comuna: doc.receptor.comuna,
      ciudad: doc.receptor.ciudad,
      correo: doc.receptor.correo,
      contacto: doc.receptor.contacto
    });

    const items = doc.items.map((i) => {
      const currency = i.currency ?? 'CLP';
      return InvoiceItem.create({
        linea: i.linea,
        nombre: i.nombre,
        descripcion: i.descripcion,
        cantidad: Money.fromDecimal(i.cantidad, currency),
        precioUnitario: Money.fromDecimal(i.precioUnitario, currency),
        esExento: i.esExento,
        descuentoPct: i.descuentoPct,
        descuentoMonto: i.descuentoMonto
          ? Money.fromDecimal(i.descuentoMonto, currency)
          : undefined
      });
    });

    const totalsCurrency = doc.totales.currency ?? 'CLP';
    const totales = InvoiceTotals.create({
      montoNeto: Money.fromDecimal(doc.totales.montoNeto, totalsCurrency),
      montoExento: Money.fromDecimal(doc.totales.montoExento, totalsCurrency),
      tasaIva: doc.totales.tasaIva,
      montoIva: Money.fromDecimal(doc.totales.montoIva, totalsCurrency),
      montoTotal: Money.fromDecimal(doc.totales.montoTotal, totalsCurrency)
    });

    return Invoice.reconstitute({
      tenantId: doc.tenantId,
      environment: doc.environment,
      referencia: doc.referencia && {
        tpoDocRef: doc.referencia.tpoDocRef,
        folioRef: doc.referencia.folioRef,
        fchRef: doc.referencia.fchRef,
        codRef: doc.referencia.codRef,
        razonRef: doc.referencia.razonRef
      },
      despacho: doc.despacho && {
        indTraslado: doc.despacho.indTraslado,
        tipoDespacho: doc.despacho.tipoDespacho,
        transporte: doc.despacho.transporte && {
          patente: doc.despacho.transporte.patente,
          rutTransportista: doc.despacho.transporte.rutTransportista,
          rutChofer: doc.despacho.transporte.rutChofer,
          nombreChofer: doc.despacho.transporte.nombreChofer,
          dirDestino: doc.despacho.transporte.dirDestino,
          cmnaDestino: doc.despacho.transporte.cmnaDestino,
          ciudadDestino: doc.despacho.transporte.ciudadDestino
        }
      },
      tipoDte: TipoDte.of(doc.tipoDte),
      folio: doc.folio,
      fechaEmision: doc.fechaEmision,
      emisor,
      receptor,
      items,
      totales,
      estado: doc.estado as InvoiceStatus,
      idempotencyKey: doc.idempotencyKey,
      tedXml: doc.tedXml,
      dteXml: doc.dteXml,
      signedDteXml: doc.signedDteXml,
      envioDteXml: doc.envioDteXml,
      transmissionStage: doc.transmission?.stage,
      transmission: doc.transmission && (typeof doc.toObject === 'function'
        ? doc.toObject().transmission : doc.transmission),
      updatedAt: doc.updatedAt,
      trackId: doc.trackId,
      glosaRechazo: doc.glosaRechazo,
      observaciones: doc.observaciones ? [...doc.observaciones] : undefined
    });
  }
}
