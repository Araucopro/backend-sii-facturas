import { Schema } from 'mongoose';
import type { BoletaRecord } from '../../../../domain/dte/ports/boleta.repository.js';

export const BoletaSchema = new Schema<BoletaRecord>(
  {
    tenantId: { type: String, required: true },
    environment: { type: String, enum: ['CERTIFICATION', 'PRODUCTION'], required: true },
    idempotencyKey: { type: String, required: true },
    requestHash: { type: String, required: true },
    tipoDte: { type: Number, enum: [39, 41], required: true },
    estado: { type: String, required: true },
    folio: Number,
    fechaEmision: String,
    rutEmisor: String,
    rutReceptor: String,
    rutEnvia: String,
    totales: {
      type: new Schema(
        { montoNeto: Number, montoExento: Number, montoIva: Number, montoTotal: Number },
        { _id: false }
      ),
      required: false
    },
    signedDteXml: String,
    envioBoletaXml: String,
    trackId: String,
    rawResponse: String,
    reason: String
  },
  { timestamps: true, collection: 'boletas' }
);

BoletaSchema.index({ tenantId: 1, environment: 1, idempotencyKey: 1 }, { unique: true });
BoletaSchema.index(
  { tenantId: 1, environment: 1, tipoDte: 1, folio: 1 },
  { unique: true, partialFilterExpression: { folio: { $exists: true } } }
);
