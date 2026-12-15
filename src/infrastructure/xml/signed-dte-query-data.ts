import { create } from 'xmlbuilder2';
import type { XMLBuilder } from 'xmlbuilder2/lib/interfaces.js';
import { FiscalValidationError } from '../../domain/dte/errors/fiscal-domain.error.js';
import type { SiiDteStatusData } from '../../domain/sii/values/sii-domain.types.js';

const dsig = 'http://www.w3.org/2000/09/xmldsig#';

function isNamed({ node }: XMLBuilder, name: string, namespace?: string): boolean {
  return 'localName' in node && node.localName === name &&
    (namespace === undefined || ('namespaceURI' in node && node.namespaceURI === namespace));
}

function child(parent: XMLBuilder | undefined, name: string, namespace?: string) {
  return parent?.find((candidate) => isNamed(candidate, name, namespace));
}

function field(parent: XMLBuilder | undefined, name: string, namespace?: string): string {
  const value = child(parent, name, namespace)?.node.textContent?.trim();
  if (!value) {
    throw new FiscalValidationError(`Falta ${name} en el XML firmado del DTE`);
  }
  return value;
}

function headerOf(dte: XMLBuilder) {
  return child(child(dte, 'Documento'), 'Encabezado');
}

function readData(dte: XMLBuilder): SiiDteStatusData {
  const header = headerOf(dte);
  const id = child(header, 'IdDoc');
  const emisor = field(child(header, 'Emisor'), 'RUTEmisor');
  const receptor = field(child(header, 'Receptor'), 'RUTRecep');
  const date = field(id, 'FchEmis');
  const firmaDte = field(child(dte, 'Signature', dsig), 'SignatureValue', dsig)
    .replace(/\s/g, '');
  const rutPattern = /^\d+-[\dK]$/;
  if (!rutPattern.test(emisor) || !rutPattern.test(receptor) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new FiscalValidationError('RUT o fecha inválidos en el XML firmado del DTE');
  }
  const [rutEmpresa, dvEmpresa] = emisor.split('-');
  const [rutReceptor, dvReceptor] = receptor.split('-');
  const [year, month, day] = date.split('-');

  return {
    rutEmpresa,
    dvEmpresa,
    rutReceptor,
    dvReceptor,
    tipoDte: field(id, 'TipoDTE'),
    folioDte: field(id, 'Folio'),
    fechaEmisionDte: `${day}-${month}-${year}`,
    montoDte: field(child(header, 'Totales'), 'MntTotal'),
    firmaDte
  };
}

export function readVerifiedDteQueryData(
  signedDteXml: string,
  envioDteXml: string,
  tipoDte: number,
  folio: number
): SiiDteStatusData {
  let signedDte: XMLBuilder;
  let envelope: XMLBuilder;
  try {
    signedDte = create(signedDteXml).root();
    envelope = create(envioDteXml).root();
  } catch {
    throw new FiscalValidationError('No se pudo leer el XML firmado o el sobre EnvioDTE guardado');
  }
  if (!isNamed(signedDte, 'DTE') || !isNamed(envelope, 'EnvioDTE')) {
    throw new FiscalValidationError('Se requiere el DTE firmado y su sobre EnvioDTE guardado');
  }

  const data = readData(signedDte);
  if (data.tipoDte !== String(tipoDte) || data.folioDte !== String(folio)) {
    throw new FiscalValidationError('El tipo DTE o folio del XML firmado difieren de los solicitados');
  }
  const matches = child(envelope, 'SetDTE')?.filter((dte) => {
    if (!isNamed(dte, 'DTE')) return false;
    const id = child(headerOf(dte), 'IdDoc');
    return child(id, 'TipoDTE')?.node.textContent?.trim() === data.tipoDte &&
      child(id, 'Folio')?.node.textContent?.trim() === data.folioDte;
  });
  if (matches?.length !== 1) {
    throw new FiscalValidationError('El sobre guardado debe contener exactamente un DTE del tipo y folio solicitados');
  }

  const sentData = readData(matches[0]);
  for (const key of Object.keys(data) as (keyof SiiDteStatusData)[]) {
    if (sentData[key] !== data[key]) {
      throw new FiscalValidationError(`El campo ${key} difiere entre el DTE firmado y el sobre guardado`);
    }
  }
  return data;
}
