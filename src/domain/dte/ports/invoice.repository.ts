import { Invoice, InvoiceStatus } from '../entities/invoice.entity.js';
import { TipoDte } from '../values/dte-type.vo.js';
import type { Reconciliation, RecoveryGuard } from '../values/transmission.js';
import type { TransportEvidence } from '../../sii/values/sii-domain.types.js';

export interface FindInvoicesFilters {
  tenantId: string;
  tipoDte?: TipoDte;
  estado?: InvoiceStatus;
  desde?: Date;
  hasta?: Date;
  page?: number;
  limit?: number;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
}

export type TransmissionStep = { durationMs?: number } & (
  | { stage: 'PREPARING'; recovery?: RecoveryGuard }
  | { stage: 'READY' }
  | { stage: 'SENDING' }
  | { stage: 'SUBMITTED'; trackId: string; rawResponse?: string; transport?: TransportEvidence }
  | { stage: 'FAILED' | 'UPLOAD_REJECTED' | 'UNCERTAIN'; rawResponse?: string; reason: string; transport?: TransportEvidence });

export interface TransmissionRepository extends InvoiceRepository {
  recordClientStatus?(invoice: Invoice, attemptId: string, status: number): Promise<void>;
  transition(invoice: Invoice, attemptId: string, step: TransmissionStep): Promise<void>;
}

export interface RecoveryRepository extends TransmissionRepository {
  reconcile(invoice: Invoice, result: Reconciliation): Promise<void>;
}

export interface InvoiceRepository {
  save(invoice: Invoice): Promise<void>;
  findByFolio(
    tenantId: string,
    tipoDte: TipoDte,
    folio: number,
    environment?: Invoice['environment']
  ): Promise<Invoice | null>;
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string
  ): Promise<Invoice | null>;
  findMany(filters: FindInvoicesFilters): Promise<PaginatedResult<Invoice>>;
}

export const INVOICE_REPOSITORY_TOKEN = 'INVOICE_REPOSITORY';
