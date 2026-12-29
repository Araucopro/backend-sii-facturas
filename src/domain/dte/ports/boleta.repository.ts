import type { SiiEnvironment } from '../../sii/values/sii-domain.types.js';

export const BOLETA_REPOSITORY_TOKEN = 'BOLETA_REPOSITORY_TOKEN';

export type BoletaEstado =
  | 'RESERVED'   // clave tomada; aún sin XML firmado
  | 'FAILED'     // no se completó la generación o el SII no la recibió
  | 'READY'      // firmada y guardada, sin enviar
  | 'SENDING'    // POST iniciado: no reenviar
  | 'UNCERTAIN'  // sin acuse fiable: no reenviar
  | 'SUBMITTED'
  | 'ACCEPTED'
  | 'ACCEPTED_WITH_REPAIRS'
  | 'REJECTED';

export interface BoletaRecord {
  tenantId: string;
  environment: SiiEnvironment;
  idempotencyKey: string;
  requestHash: string;
  tipoDte: number;
  estado: BoletaEstado;
  folio?: number;
  fechaEmision?: string;
  rutEmisor?: string;
  rutReceptor?: string;
  rutEnvia?: string;
  totales?: { montoNeto: number; montoExento: number; montoIva: number; montoTotal: number };
  signedDteXml?: string;
  envioBoletaXml?: string;
  trackId?: string;
  rawResponse?: string;
  reason?: string;
}

export interface BoletaRepository {
  /** Atómico: si la clave ya existe devuelve el registro previo. */
  reserve(record: BoletaRecord): Promise<{ record: BoletaRecord; created: boolean }>;
  findByKey(tenantId: string, environment: SiiEnvironment, key: string): Promise<BoletaRecord | null>;
  findByFolio(
    tenantId: string, environment: SiiEnvironment, tipoDte: number, folio: number
  ): Promise<BoletaRecord | null>;
  /** Actualiza solo si el estado actual está entre los esperados. */
  update(
    record: BoletaRecord, expected: readonly BoletaEstado[], changes: Partial<BoletaRecord>
  ): Promise<boolean>;
}
