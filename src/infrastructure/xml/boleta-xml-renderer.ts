import { create } from 'xmlbuilder2';
import type { Boleta } from '../../domain/dte/entities/boleta.entity.js';
import type { Money } from '../../domain/shared/money.vo.js';
import { FiscalValidationError } from '../../domain/dte/errors/fiscal-domain.error.js';
import { formatSiiDate, formatSiiTimestamp } from './sii-timestamps.js';
import { findNonLatin1CodePoint, formatUnicodeCodePoint } from './xml-encoding.js';

const decimal = (value: Money): string => value.toDecimalString(6).replace(/\.?0+$/, '');

export class BoletaXmlRenderer {
  /** DTE sin firma, en el orden de BOLETADefType. DteSigner agrega Signature. */
  public static render(boleta: Boleta, tedXml: string, tmstFirma: Date = new Date()): string {
    if (!boleta.folio) {
      throw new FiscalValidationError('No se puede generar XML de boleta sin un folio asignado');
    }
    const root = create({ version: '1.0', encoding: 'ISO-8859-1' })
      .ele('http://www.sii.cl/SiiDte', 'DTE', { version: '1.0' })
      .att('xmlns:xsi', 'http://www.w3.org/2001/XMLSchema-instance');
    const document = root.ele('Documento', { ID: `F${boleta.folio}T${boleta.tipoDte.code}` });

    type Node = typeof document;
    const add = (parent: Node, name: string, value: string | number | undefined): void => {
      if (value !== undefined && value !== '') parent.ele(name).txt(String(value));
    };

    const header = document.ele('Encabezado');
    const idDoc = header.ele('IdDoc');
    add(idDoc, 'TipoDTE', boleta.tipoDte.code);
    add(idDoc, 'Folio', boleta.folio);
    add(idDoc, 'FchEmis', formatSiiDate(boleta.fechaEmision));
    add(idDoc, 'IndServicio', 3);
    add(idDoc, 'IndMntNeto', boleta.modalidadPrecio === 'NETO' ? 2 : undefined);
    add(idDoc, 'MedioPago', boleta.medioPago);

    const emisor = header.ele('Emisor');
    add(emisor, 'RUTEmisor', boleta.emisor.rut.toCanonical());
    add(emisor, 'RznSocEmisor', boleta.emisor.razonSocial);
    add(emisor, 'GiroEmisor', boleta.emisor.giro);
    add(emisor, 'DirOrigen', boleta.emisor.direccion);
    add(emisor, 'CmnaOrigen', boleta.emisor.comuna);
    add(emisor, 'CiudadOrigen', boleta.emisor.ciudad);

    const receptor = header.ele('Receptor');
    add(receptor, 'RUTRecep', boleta.receptor.rut.toCanonical());
    add(receptor, 'RznSocRecep', boleta.receptor.razonSocial);
    add(receptor, 'Contacto', boleta.receptor.contacto);
    add(receptor, 'CorreoRecep', boleta.receptor.correo);
    add(receptor, 'DirRecep', boleta.receptor.direccion);
    add(receptor, 'CmnaRecep', boleta.receptor.comuna);
    add(receptor, 'CiudadRecep', boleta.receptor.ciudad);

    add(header, 'RUTProvSW', boleta.rutProveedorSoftware.toCanonical());

    const totals = header.ele('Totales');
    const { montoNeto, montoExento, montoIva, montoTotal } = boleta.totales;
    if (boleta.tipoDte.code === 39) add(totals, 'MntNeto', montoNeto);
    if (montoExento > 0) add(totals, 'MntExe', montoExento);
    if (boleta.tipoDte.code === 39) add(totals, 'IVA', montoIva);
    add(totals, 'MntTotal', montoTotal);

    for (const item of boleta.items) {
      const detail = document.ele('Detalle');
      add(detail, 'NroLinDet', item.linea);
      add(detail, 'IndExe', item.esExento ? 1 : undefined);
      add(detail, 'NmbItem', item.nombre);
      add(detail, 'DscItem', item.descripcion);
      add(detail, 'QtyItem', decimal(item.cantidad));
      add(detail, 'PrcItem', decimal(item.precioUnitario));
      add(detail, 'DescuentoPct', item.descuentoPct || undefined);
      add(detail, 'DescuentoMonto', item.descuentoMonto.toClpInteger() || undefined);
      add(detail, 'MontoItem', item.getMontoItemClp());
    }

    // El TED se inserta literal para no reformatear el CAF.
    document.com('TED_SII');
    add(document, 'TmstFirma', formatSiiTimestamp(tmstFirma));

    const xml = root.end({ prettyPrint: true }).replace('<!--TED_SII-->', () => tedXml);
    const codePoint = findNonLatin1CodePoint(xml);
    if (codePoint !== undefined) {
      throw new FiscalValidationError(
        `El XML de la boleta contiene U+${formatUnicodeCodePoint(codePoint)}, no representable en ISO-8859-1`
      );
    }
    return xml;
  }
}
