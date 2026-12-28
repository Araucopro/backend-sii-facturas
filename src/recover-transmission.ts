import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createConnection } from 'mongoose';
import { MongoInvoiceRepository } from './infrastructure/persistence/mongo/mongo-invoice.repository.js';
import { MongoCertificateRepository } from './infrastructure/persistence/mongo/mongo-certificate.repository.js';
import { MongoCancellationRepository } from './infrastructure/persistence/mongo/mongo-cancellation.repository.js';
import { InvoiceSchema } from './infrastructure/persistence/mongo/schemas/invoice.schema.js';
import { CertificateSchema } from './infrastructure/persistence/mongo/schemas/certificate.schema.js';
import { CancellationSchema } from './infrastructure/persistence/mongo/schemas/cancellation.schema.js';
import { AuthenticateSiiUseCase } from './application/use-cases/authenticate-sii.use-case.js';
import { SubmitEnvioDteUseCase } from './application/use-cases/submit-envio-dte.use-case.js';
import { CreateEnvioDteUseCase } from './application/use-cases/create-envio-dte.use-case.js';
import { QueryDteStatusUseCase } from './application/use-cases/query-dte-status.use-case.js';
import { TransmitPersistedInvoice } from './application/use-cases/transmit-persisted-invoice.js';
import { RecoverTransmissionUseCase, type RecoveryRequest } from './application/use-cases/recover-transmission.use-case.js';
import { SiiHttpGateway } from './infrastructure/sii/sii-http.gateway.js';
import { siiTimeouts } from './infrastructure/sii/dte-upload-transport.js';
import { SiiError } from './domain/sii/errors/sii-domain.error.js';

export function parseRecoveryRequest(mode: string, json: string): RecoveryRequest {
  const input: RecoveryRequest = JSON.parse(json);
  if (!['--reconcile', '--authorize-once'].includes(mode) ||
      (mode === '--authorize-once') !== !!input.authorization ||
      !['CERTIFICATION', 'PRODUCTION'].includes(input.environment) ||
      process.env.SII_ENVIRONMENT !== input.environment) throw new Error('InvalidRecoveryMode');
  input.updatedAt = new Date(input.updatedAt);
  if (input.authorization) input.authorization.historyCheckedAt = new Date(input.authorization.historyCheckedAt);
  return input;
}

async function run() {
  if (process.argv.length !== 3 || !process.env.MONGODB_URI) throw new Error('InvalidConfiguration');
  const request = parseRecoveryRequest(process.argv[2], readFileSync(0, 'utf8'));
  const options = siiTimeouts(key => process.env[key]);
  const db = await createConnection(process.env.MONGODB_URI, {
    autoIndex: false, autoCreate: false, retryWrites: false, bufferCommands: false
  }).asPromise();
  try {
    const invoices = new MongoInvoiceRepository(db.model('Invoice', InvoiceSchema));
    const cancellations = new MongoCancellationRepository(db.model('InvoiceCancellation', CancellationSchema));
    const certs = new MongoCertificateRepository(db.model('Certificate', CertificateSchema));
    const gateway = new SiiHttpGateway(options);
    const auth = new AuthenticateSiiUseCase(certs, gateway);
    const useCase = new RecoverTransmissionUseCase(invoices, cancellations, new QueryDteStatusUseCase(auth, gateway),
      new TransmitPersistedInvoice(invoices, certs, new CreateEnvioDteUseCase(certs),
        new SubmitEnvioDteUseCase(auth, gateway)), options.limits.totalMs);
    const { outcome, trackId } = await useCase.execute(request);
    console.log(JSON.stringify({ outcome, trackId }));
  } finally {
    await db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((error: unknown) => {
    console.error('Operación detenida. Revisar el intento antes de continuar.',
      error instanceof SiiError ? { phase: error.transport?.phase, code: error.transport?.errorCode } : 'Verificar precondiciones y persistencia');
    process.exitCode = 1;
  });
}
