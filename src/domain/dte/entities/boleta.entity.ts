import { Rut } from '../../shared/rut.vo.js';
import { Money } from '../../shared/money.vo.js';
import { FiscalValidationError } from '../errors/fiscal-domain.error.js';
import { InvoiceItem, type InvoiceItemProps } from './invoice-item.entity.js';
import { Issuer } from './issuer.entity.js';
import type { TipoDte } from '../values/dte-type.vo.js';
import { BoletaTotals, type ModalidadPrecio } from '../values/boleta-totals.vo.js';
import type { SiiEnvironment } from '../../sii/values/sii-domain.types.js';

export const RUT_CONSUMIDOR_FINAL = '66666666-6';
/** Formato v4.2: sobre este monto se exige identificar al receptor y el medio de pago. */
export const UMBRAL_IDENTIFICACION_UF = 135;

export interface BoletaReceptorProps {
  rut?: Rut;
  razonSocial?: string;
  contacto?: string;
  correo?: string;
  direccion?: string;
  comuna?: string;
  ciudad?: string;
}

export type BoletaReceptor = Readonly<
  Omit<BoletaReceptorProps, 'rut' | 'razonSocial'> & { rut: Rut; razonSocial: string }
>;

export interface CreateBoletaProps {
  tenantId: string;
  tipoDte: TipoDte;
  environment?: SiiEnvironment;
  fechaEmision: Date;
  emisor: Issuer;
  receptor?: BoletaReceptorProps;
  items: InvoiceItemProps[];
  /** Obligatoria en DTE 39 y prohibida en DTE 41. */
  modalidadPrecio?: ModalidadPrecio;
  medioPago?: number;
  /** RUT del proveedor del software; en desarrollo propio, el del emisor. */
  rutProveedorSoftware: Rut;
  /** Valor en pesos de la UF del día de emisión, entregado por el servidor. */
  valorUf: string | number;
}

// Dec5Type del XSD: 12 enteros y 6 decimales, en la escala de Money.
const MAX_DECIMAL_ESCALADO = 999_999_999_999_999_999n;

export class Boleta {
  private _folio?: number;

  private constructor(
    public readonly tenantId: string,
    public readonly tipoDte: TipoDte,
    public readonly environment: SiiEnvironment | undefined,
    public readonly fechaEmision: Date,
    public readonly emisor: Issuer,
    public readonly receptor: BoletaReceptor,
    public readonly items: readonly InvoiceItem[],
    public readonly totales: BoletaTotals,
    public readonly modalidadPrecio: ModalidadPrecio | undefined,
    public readonly medioPago: number | undefined,
    public readonly rutProveedorSoftware: Rut
  ) {}

  public get folio(): number | undefined {
    return this._folio;
  }

  public assignFolio(folio: number): void {
    if (this._folio !== undefined || !Number.isInteger(folio) || folio <= 0 || folio > 9_999_999_999) {
      throw new FiscalValidationError('Folio de boleta inválido o ya asignado');
    }
    this._folio = folio;
  }

  public static create(props: CreateBoletaProps): Boleta {
    if (!props.tenantId?.trim()) {
      throw new FiscalValidationError('El tenantId es obligatorio para toda operación');
    }
    if (!props.tipoDte.isBoleta()) {
      throw new FiscalValidationError('La emisión de boletas admite únicamente DTE 39 y 41');
    }
    const exenta = props.tipoDte.code === 41;
    if (exenta && props.modalidadPrecio !== undefined) {
      throw new FiscalValidationError('El DTE 41 no admite modalidad de precios bruta o neta');
    }
    if (!exenta && props.modalidadPrecio !== 'BRUTO' && props.modalidadPrecio !== 'NETO') {
      throw new FiscalValidationError('El DTE 39 requiere modalidadPrecio BRUTO o NETO');
    }
    if (!props.emisor) {
      throw new FiscalValidationError('Los datos del emisor son obligatorios');
    }
    if (!props.rutProveedorSoftware) {
      throw new FiscalValidationError('El RUT del proveedor de software es obligatorio');
    }
    if (!(props.fechaEmision instanceof Date) || Number.isNaN(props.fechaEmision.getTime())) {
      throw new FiscalValidationError('La fecha de emisión no es válida');
    }
    const year = props.fechaEmision.getUTCFullYear();
    if (year < 2003 || year > 2050) {
      throw new FiscalValidationError('La fecha de emisión está fuera del rango admitido');
    }
    Boleta.assertText('razón social del emisor', props.emisor.razonSocial, 100);
    Boleta.assertText('giro del emisor', props.emisor.giro, 80);
    Boleta.assertText('dirección del emisor', props.emisor.direccion, 70);
    Boleta.assertText('comuna del emisor', props.emisor.comuna, 20);
    Boleta.assertText('ciudad del emisor', props.emisor.ciudad, 20);
    if (props.medioPago !== undefined &&
        (!Number.isInteger(props.medioPago) || props.medioPago < 1 || props.medioPago > 5)) {
      throw new FiscalValidationError('medioPago debe ser un entero entre 1 y 5');
    }

    const items = Boleta.createItems(props.items, exenta);
    const totales = BoletaTotals.calculate(items, props.modalidadPrecio);
    if (!exenta && totales.montoNeto === 0) {
      throw new FiscalValidationError(
        'El DTE 39 requiere monto neto positivo; una venta totalmente exenta es DTE 41'
      );
    }
    if (totales.montoTotal <= 0) {
      throw new FiscalValidationError('El monto total de la boleta debe ser mayor a cero');
    }

    const receptor = Boleta.createReceptor(props.receptor);
    Boleta.assertThreshold(totales.montoTotal, receptor, props.medioPago, props.valorUf);

    return new Boleta(
      props.tenantId, props.tipoDte, props.environment, props.fechaEmision, props.emisor,
      receptor, Object.freeze(items), totales, props.modalidadPrecio, props.medioPago,
      props.rutProveedorSoftware
    );
  }

  private static createItems(lines: InvoiceItemProps[], exenta: boolean): InvoiceItem[] {
    if (!lines?.length || lines.length > 1000) {
      throw new FiscalValidationError('Una boleta requiere entre 1 y 1000 líneas de detalle');
    }
    if (new Set(lines.map((line) => line.linea)).size !== lines.length) {
      throw new FiscalValidationError('Existen números de línea duplicados en el detalle');
    }
    return lines.map((line) => {
      if (!Number.isInteger(line.linea) || line.linea > 1000) {
        throw new FiscalValidationError('El número de línea debe ser un entero entre 1 y 1000');
      }
      if (exenta && line.esExento !== true) {
        throw new FiscalValidationError('El DTE 41 requiere esExento=true en todas las líneas');
      }
      Boleta.assertText('nombre del ítem', line.nombre, 80);
      Boleta.assertText('descripción del ítem', line.descripcion, 1000, true);
      for (const value of [line.cantidad, line.precioUnitario]) {
        const raw = value.getRawScaledAmount();
        if (value.currency !== 'CLP' || raw <= 0n || raw > MAX_DECIMAL_ESCALADO) {
          throw new FiscalValidationError(
            'Cantidad y precio deben ser positivos, en CLP y de hasta 12 enteros y 6 decimales'
          );
        }
      }
      // InvoiceItem aplica las reglas comunes; el descuento se calcula aquí en
      // pesos enteros para que MontoItem = cantidad x precio - DescuentoMonto.
      const gross = InvoiceItem.create({ ...line, descuentoPct: undefined, descuentoMonto: undefined });
      const discount = Boleta.discountClp(line, gross.subtotal);
      return InvoiceItem.create({ ...line, descuentoMonto: Money.fromInteger(discount) });
    });
  }

  private static discountClp(line: InvoiceItemProps, gross: Money): number {
    const fixed = line.descuentoMonto;
    if (fixed && (fixed.isNegative() || fixed.getRawScaledAmount() % 1_000_000n !== 0n)) {
      throw new FiscalValidationError('El monto de descuento debe expresarse en pesos enteros');
    }
    const pct = line.descuentoPct ?? 0;
    const hundredths = Math.round(pct * 100);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100 || Math.abs(pct * 100 - hundredths) > 1e-8) {
      throw new FiscalValidationError('El porcentaje de descuento debe estar entre 0 y 100 con hasta 2 decimales');
    }
    if (hundredths === 0) return fixed?.toClpInteger() ?? 0;
    // Redondeo mitad arriba sobre el importe escalado (6 decimales) y centésimas de %.
    const divisor = 10_000n * 1_000_000n;
    const computed = Number(
      (gross.getRawScaledAmount() * BigInt(hundredths) + divisor / 2n) / divisor
    );
    if (fixed && !fixed.isZero() && fixed.toClpInteger() !== computed) {
      throw new FiscalValidationError('descuentoMonto no coincide con descuentoPct');
    }
    return computed;
  }

  private static createReceptor(props: BoletaReceptorProps = {}): BoletaReceptor {
    Boleta.assertText('nombre del receptor', props.razonSocial, 100);
    Boleta.assertText('contacto del receptor', props.contacto, 80);
    Boleta.assertText('correo del receptor', props.correo, 80);
    Boleta.assertText('dirección del receptor', props.direccion, 70);
    Boleta.assertText('comuna del receptor', props.comuna, 20);
    Boleta.assertText('ciudad del receptor', props.ciudad, 20);
    return Object.freeze({
      ...props,
      rut: props.rut ?? Rut.of(RUT_CONSUMIDOR_FINAL),
      razonSocial: props.razonSocial?.trim() ?? ''
    });
  }

  private static assertThreshold(
    total: number,
    receptor: BoletaReceptor,
    medioPago: number | undefined,
    valorUf: string | number
  ): void {
    const uf = Money.fromDecimal(valorUf ?? '');
    if (uf.isZero() || uf.isNegative()) {
      throw new FiscalValidationError('El valor de la UF debe ser mayor a cero');
    }
    if (!Money.fromInteger(total).isGreaterThan(uf.multiply(UMBRAL_IDENTIFICACION_UF))) return;
    if (receptor.rut.toCanonical() === RUT_CONSUMIDOR_FINAL || !receptor.razonSocial ||
        medioPago === undefined) {
      throw new FiscalValidationError(
        'Sobre 135 UF se requiere RUT real y nombre del receptor, y el medio de pago'
      );
    }
  }

  // Los campos opcionales ausentes se omiten; los presentes deben ser emitibles.
  private static assertText(
    field: string,
    value: string | undefined,
    max: number,
    multiline = false
  ): void {
    if (value === undefined) return;
    const forbidden = multiline
      ? /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]|[^\u0000-\u00FF]/
      : /[\u0000-\u001F\u007F-\u009F]|[^\u0000-\u00FF]/;
    if (!value.trim() || value.length > max || forbidden.test(value)) {
      throw new FiscalValidationError(
        `El campo ${field} debe tener entre 1 y ${max} caracteres ISO-8859-1 sin controles`
      );
    }
  }
}
