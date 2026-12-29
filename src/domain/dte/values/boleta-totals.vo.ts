import { FiscalValidationError } from '../errors/fiscal-domain.error.js';
import type { InvoiceItem } from '../entities/invoice-item.entity.js';

export type ModalidadPrecio = 'BRUTO' | 'NETO';

export const TASA_IVA_BOLETA = 19;

export class BoletaTotals {
  private constructor(
    public readonly montoNeto: number,
    public readonly montoExento: number,
    public readonly montoIva: number,
    public readonly montoTotal: number
  ) {}

  public getTotalClp(): number {
    return this.montoTotal;
  }

  /** Sin modalidad (DTE 41) todas las líneas deben ser exentas. */
  public static calculate(
    items: readonly InvoiceItem[],
    modalidad: ModalidadPrecio | undefined
  ): BoletaTotals {
    let afecto = 0n;
    let exento = 0n;
    for (const item of items) {
      if (item.esExento) exento += BigInt(item.getMontoItemClp());
      else afecto += BigInt(item.getMontoItemClp());
    }

    const tasa = BigInt(TASA_IVA_BOLETA);
    let neto = afecto;
    let iva = 0n;
    if (modalidad === 'BRUTO') {
      // Neto = afecto / 1,19 redondeado. El IVA es la diferencia, de modo que
      // el total siempre coincide con el precio cobrado (puede variar $1
      // respecto de 19 % x neto).
      const divisor = 100n + tasa;
      neto = (afecto * 200n + divisor) / (2n * divisor);
      iva = afecto - neto;
    } else if (modalidad === 'NETO') {
      iva = (neto * tasa + 50n) / 100n;
    } else if (afecto !== 0n) {
      throw new FiscalValidationError('Una boleta exenta no admite líneas afectas');
    }

    const total = neto + iva + exento;
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new FiscalValidationError('El monto de la boleta excede el máximo admitido');
    }
    return new BoletaTotals(Number(neto), Number(exento), Number(iva), Number(total));
  }
}
