import { Rut } from '../../shared/rut.vo.js';
import { FiscalValidationError } from '../errors/fiscal-domain.error.js';
import type { TipoDte } from './dte-type.vo.js';

export interface Transporte {
  patente?: string;
  rutTransportista?: string;
  rutChofer?: string;
  nombreChofer?: string;
  dirDestino?: string;
  cmnaDestino?: string;
  ciudadDestino?: string;
}

/** Datos propios de la guía de despacho (DTE 52). */
export interface Despacho {
  indTraslado: number;
  tipoDespacho?: number;
  transporte?: Transporte;
}

const MAX_LENGTHS: ReadonlyArray<[keyof Transporte, number]> = [
  ['patente', 8], ['rutTransportista', 10], ['rutChofer', 10], ['nombreChofer', 30],
  ['dirDestino', 70], ['cmnaDestino', 20], ['ciudadDestino', 20]
];

// Se ejecuta antes de reservar folio.
export function assertDespacho(tipo: TipoDte, despacho: Despacho | undefined, total: number): void {
  if (!tipo.isGuiaDespacho()) {
    if (despacho) throw new FiscalValidationError('Los datos de despacho solo corresponden al DTE 52');
    return;
  }
  if (!despacho || ![1, 2, 3, 4, 5, 6, 7].includes(despacho.indTraslado)) {
    throw new FiscalValidationError('El DTE 52 requiere indTraslado entre 1 y 7');
  }
  if (despacho.tipoDespacho !== undefined && ![1, 2, 3].includes(despacho.tipoDespacho)) {
    throw new FiscalValidationError('tipoDespacho debe ser 1, 2 o 3');
  }
  if (despacho.indTraslado === 1 && total <= 0) {
    throw new FiscalValidationError('Una guía que constituye venta requiere montos mayores a cero');
  }
  const transporte = despacho.transporte ?? {};
  for (const [field, max] of MAX_LENGTHS) {
    const value = transporte[field];
    if (value !== undefined &&
        (!value.trim() || value.length > max || /[\u0000-\u001F]|[^\u0000-\u00FF]/.test(value))) {
      throw new FiscalValidationError(`${field} debe tener entre 1 y ${max} caracteres ISO-8859-1`);
    }
  }
  for (const rut of [transporte.rutTransportista, transporte.rutChofer]) {
    if (rut !== undefined && Rut.of(rut).toCanonical() !== rut) {
      throw new FiscalValidationError('Los RUT de transporte deben ir sin puntos y con guion');
    }
  }
  if (!transporte.rutChofer !== !transporte.nombreChofer) {
    throw new FiscalValidationError('El chofer requiere RUT y nombre');
  }
}
