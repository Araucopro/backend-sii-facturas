import { EnvioDteBuilder } from './envio-dte-builder.js';
import type { DigitalCertificate } from '../../domain/certificate/values/digital-certificate.vo.js';
import type { Rut } from '../../domain/shared/rut.vo.js';
import { FiscalValidationError } from '../../domain/dte/errors/fiscal-domain.error.js';

export interface EnvioBoletaOptions {
  rutEmisor: Rut;
  rutEnvia: Rut;
  fchResol: string;
  nroResol: number;
  tmstFirmaEnv?: Date;
}

const RUT_SII = '60803000-K';
export const MAX_BOLETAS_POR_ENVIO = 500;

export class EnvioBoletaBuilder {
  public static buildAndSign(
    signedDteXmls: string[],
    certificate: DigitalCertificate,
    options: EnvioBoletaOptions
  ): string {
    if (!signedDteXmls?.length || signedDteXmls.length > MAX_BOLETAS_POR_ENVIO) {
      throw new FiscalValidationError('Un EnvioBOLETA requiere entre 1 y 500 boletas');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(options.fchResol ?? '') ||
        !Number.isInteger(options.nroResol) || options.nroResol < 0 || options.nroResol > 999999) {
      throw new FiscalValidationError('La carátula requiere fchResol (AAAA-MM-DD) y nroResol válidos');
    }
    const rutEmisor = options.rutEmisor.toCanonical();
    const fragments = EnvioDteBuilder.extractDteFragments(signedDteXmls);

    const counts = new Map<number, number>();
    for (const fragment of fragments) {
      const tipo = Number(fragment.match(/<TipoDTE>(\d+)<\/TipoDTE>/)?.[1]);
      if (tipo !== 39 && tipo !== 41) {
        throw new FiscalValidationError('Un EnvioBOLETA admite únicamente DTE 39 y 41');
      }
      if (fragment.match(/<RUTEmisor>([^<]+)<\/RUTEmisor>/)?.[1] !== rutEmisor) {
        throw new FiscalValidationError('El emisor de la boleta difiere de la carátula');
      }
      counts.set(tipo, (counts.get(tipo) ?? 0) + 1);
    }
    const subtotals = [...counts].sort(([a], [b]) => a - b).map(([tipo, total]) =>
      `  <SubTotDTE>\n   <TpoDTE>${tipo}</TpoDTE>\n   <NroDTE>${total}</NroDTE>\n  </SubTotDTE>\n`
    ).join('');

    const unsigned =
      `<EnvioBOLETA xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.sii.cl/SiiDte EnvioBOLETA_v11.xsd" version="1.0">\n` +
      `<SetDTE ID="SetDoc">\n` +
      ` <Caratula version="1.0">\n` +
      `  <RutEmisor>${rutEmisor}</RutEmisor>\n` +
      `  <RutEnvia>${options.rutEnvia.toCanonical()}</RutEnvia>\n` +
      `  <RutReceptor>${RUT_SII}</RutReceptor>\n` +
      `  <FchResol>${options.fchResol}</FchResol>\n` +
      `  <NroResol>${options.nroResol}</NroResol>\n` +
      `  <TmstFirmaEnv></TmstFirmaEnv>\n` +
      subtotals +
      ` </Caratula>\n` +
      fragments.join('\n') +
      `\n</SetDTE>\n` +
      `</EnvioBOLETA>`;

    return EnvioDteBuilder.signSet(
      unsigned, 'EnvioBOLETA', fragments, certificate, options.tmstFirmaEnv
    );
  }

  public static validateSignatures(envioXml: string, referenceIds: readonly string[]): void {
    EnvioDteBuilder.validateSignatures(envioXml, referenceIds, 'EnvioBOLETA');
  }
}
