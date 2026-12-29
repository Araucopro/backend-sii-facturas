import { create } from 'xmlbuilder2';
import type { XMLBuilder } from 'xmlbuilder2/lib/interfaces.js';
import type { SiiDteStatusGateway, SiiGateway } from '../../domain/sii/ports/sii-gateway.port.js';
import type {
  SiiEnvironment,
  SiiSendParams,
  SiiSendResult,
  SiiQueryStatusParams,
  SiiSendStatusResult,
  SiiSendStatusEnum,
  SiiDteStatusData,
  SiiDteStatusResult
} from '../../domain/sii/values/sii-domain.types.js';
import {
  SiiAuthenticationError,
  SiiInvalidResponseError,
  SiiSubmissionError,
  SiiError
} from '../../domain/sii/errors/sii-domain.error.js';
import { FiscalValidationError } from '../../domain/dte/errors/fiscal-domain.error.js';
import {
  findNonLatin1CodePoint,
  formatUnicodeCodePoint
} from '../xml/xml-encoding.js';
import { EnvioDteBuilder } from '../xml/envio-dte-builder.js';

import { DteUploadTransport, milliseconds, networkError, type UploadTimeouts, type UploadTransport } from './dte-upload-transport.js';

const extractXmlTagValue = (
  xml: string,
  tagName: string
): string | undefined => {
  const qualifiedName = `(?:[A-Za-z_][\\w.-]*:)?${tagName}`;
  const unescapedMatch = xml.match(
    new RegExp(`<${qualifiedName}>([\\s\\S]*?)<\\/${qualifiedName}>`, 'i')
  );
  if (unescapedMatch) {
    return unescapedMatch[1].trim();
  }

  const escapedMatch = xml.match(
    new RegExp(
      `&lt;${qualifiedName}&gt;([\\s\\S]*?)&lt;\\/${qualifiedName}&gt;`,
      'i'
    )
  );
  return escapedMatch?.[1].trim();
};

export interface SiiHttpGatewayOptions {
  timeoutMs?: number;
  upload?: UploadTransport;
  limits?: UploadTimeouts;
}

export class SiiHttpGateway implements SiiGateway, SiiDteStatusGateway {
  private readonly timeoutMs: number;
  private readonly upload: UploadTransport;

  constructor(options?: SiiHttpGatewayOptions) {
    this.timeoutMs = milliseconds(options?.timeoutMs, 30000);
    this.upload = options?.upload ?? new DteUploadTransport(options?.limits);
  }

  private getBaseUrl(env: SiiEnvironment): string {
    return env === 'CERTIFICATION'
      ? 'https://maullin.sii.cl'
      : 'https://palena.sii.cl';
  }

  public async getSeed(env: SiiEnvironment): Promise<string> {
    const url = `${this.getBaseUrl(env)}/DTEWS/CrSeed.jws`;
    const soapEnvelope =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">` +
      `<SOAP-ENV:Body>` +
      `<getSeed xmlns="http://DefaultNamespace"/>` +
      `</SOAP-ENV:Body>` +
      `</SOAP-ENV:Envelope>`;

    const responseText = await this.postSoap(url, soapEnvelope, 'getSeed');

    // Parsear semilla desde respuesta (puede venir en XML plano o escapado en CDATA/entidades)
    const match =
      responseText.match(/<SEMILLA>(\d+)<\/SEMILLA>/i) ||
      responseText.match(/&lt;SEMILLA&gt;(\d+)&lt;\/SEMILLA&gt;/i);

    if (!match || !match[1]) {
      throw new SiiAuthenticationError(
        'Respuesta del SII sin semilla válida'
      );
    }

    return match[1];
  }

  public async getToken(
    signedSeedXml: string,
    env: SiiEnvironment
  ): Promise<string> {
    const url = `${this.getBaseUrl(env)}/DTEWS/GetTokenFromSeed.jws`;
    const soapEnvelope =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">` +
      `<SOAP-ENV:Body>` +
      `<getToken xmlns="http://DefaultNamespace">` +
      `<pszXml xsi:type="xsd:string"><![CDATA[${signedSeedXml}]]></pszXml>` +
      `</getToken>` +
      `</SOAP-ENV:Body>` +
      `</SOAP-ENV:Envelope>`;

    const responseText = await this.postSoap(url, soapEnvelope, 'getToken');

    // Parsear token desde respuesta
    const match =
      responseText.match(/<TOKEN>([A-Za-z0-9_-]+)<\/TOKEN>/i) ||
      responseText.match(/&lt;TOKEN&gt;([A-Za-z0-9_-]+)&lt;\/TOKEN&gt;/i);

    if (!match || !match[1]) {
      throw new SiiAuthenticationError('El SII no entregó un token válido');
    }

    return match[1];
  }

  public async sendDte(params: SiiSendParams): Promise<SiiSendResult> {
    const url = `${this.getBaseUrl(params.env)}/cgi_dte/UPL/DTEUpload`;

    const formData = new FormData();
    formData.append('rutSender', String(params.rutSender.body));
    formData.append('dvSender', String(params.rutSender.dv));
    formData.append('rutCompany', String(params.rutCompany.body));
    formData.append('dvCompany', String(params.rutCompany.dv));

    // Buffer.from(..., 'latin1') truncaría silenciosamente caracteres > U+00FF.
    // Fallar antes de convertir para no enviar bytes distintos al XML firmado.
    const nonLatin1CodePoint = findNonLatin1CodePoint(params.envioDteXml);
    if (nonLatin1CodePoint !== undefined) {
      throw new SiiSubmissionError(
        `El XML del EnvioDTE contiene U+${formatUnicodeCodePoint(nonLatin1CodePoint)}, no representable en ISO-8859-1`
      );
    }

    // El SII exige el archivo codificado en ISO-8859-1 (latin1).
    const xmlBuffer = Buffer.from(params.envioDteXml, 'latin1');
    const transmittedXml = xmlBuffer.toString('latin1');
    if (transmittedXml !== params.envioDteXml) {
      throw new FiscalValidationError(
        'La serialización ISO-8859-1 alteró el XML EnvioDTE antes de transmitirlo'
      );
    }

    EnvioDteBuilder.validateSignatures(transmittedXml, params.dteReferenceIds ?? []);

    const blob = new Blob([xmlBuffer], { type: 'text/xml' });
    formData.append('archivo', blob, 'envio.xml');

    const result = await this.upload.post(url, formData, {
      Cookie: `TOKEN=${params.token}`,
      'User-Agent': 'Mozilla/4.0 (compatible; PROG 1.0; Windows NT 5.0; YComp 5.0.2.4)'
    });
    const invalid = () => networkError(new SiiInvalidResponseError(
      `Respuesta de carga inválida o ambigua (HTTP ${result.status})`
    ), result.transport);
    if (result.status !== 200 || /<!DOCTYPE/i.test(result.text)) throw invalid();
    let root: XMLBuilder;
    try {
      root = create(result.text).root();
    } catch {
      throw invalid();
    }
    const values = (name: string) => root.filter(({ node }) =>
      'localName' in node && node.localName === name, false, true
    ).map(x => x.node.textContent?.trim() ?? '');
    const statuses = values('STATUS');
    const tracks = values('TRACKID');
    if (root.node.nodeName !== 'RECEPCIONDTE' || statuses.length !== 1 ||
        !/^\d+$/.test(statuses[0]) || tracks.length > 1) throw invalid();
    const status = statuses[0];
    const trackId = tracks[0];
    // No persistir campos libres de la respuesta que puedan contener secretos.
    const rawResponse = `<RECEPCIONDTE><STATUS>${status}</STATUS>` +
      (trackId && /^\d+$/.test(trackId) ? `<TRACKID>${trackId}</TRACKID>` : '') + '</RECEPCIONDTE>';
    if (status !== '0') {
      if (trackId && !/^0+$/.test(trackId)) throw invalid();
      throw networkError(new SiiSubmissionError(`Carga rechazada por el SII (STATUS ${status})`,
        status, rawResponse), result.transport);
    }
    if (!trackId || !/^\d+$/.test(trackId) || /^0+$/.test(trackId)) throw invalid();
    return { trackId, status, rawResponse, transport: result.transport };
  }

  public async querySendStatus(
    params: SiiQueryStatusParams
  ): Promise<SiiSendStatusResult> {
    const url = `${this.getBaseUrl(params.env)}/DTEWS/QueryEstUp.jws`;
    const soapEnvelope =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">` +
      `<SOAP-ENV:Body>` +
      `<getEstUp xmlns="http://DefaultNamespace">` +
      `<RutCompania xsi:type="xsd:string">${params.rutCompany.body}</RutCompania>` +
      `<DvCompania xsi:type="xsd:string">${params.rutCompany.dv}</DvCompania>` +
      `<TrackId xsi:type="xsd:string">${params.trackId}</TrackId>` +
      `<Token xsi:type="xsd:string">${params.token}</Token>` +
      `</getEstUp>` +
      `</SOAP-ENV:Body>` +
      `</SOAP-ENV:Envelope>`;

    const responseText = await this.postSoap(url, soapEnvelope, 'getEstUp');

    const rawEstado = (
      extractXmlTagValue(responseText, 'ESTADO') ??
      extractXmlTagValue(responseText, 'ESTADO_ENVIO') ??
      'UNKNOWN'
    ).toUpperCase();
    let glosa = extractXmlTagValue(responseText, 'GLOSA');
    const named = (name: string) => ({ node }: XMLBuilder) =>
      'localName' in node && node.localName === name;
    const inner = create(responseText).root().find(named('getEstUpReturn'), false, true)?.node.textContent?.trim();
    const root = inner && !/<!DOCTYPE/i.test(inner) ? create(inner).root() : undefined;
    const tracks = root?.filter(named('TRACKID'), false, true) ?? [];
    if (tracks.length && (tracks.length !== 1 ||
        tracks[0].node.textContent?.trim().replace(/^0+/, '') !== params.trackId.replace(/^0+/, ''))) {
      throw new SiiInvalidResponseError('El Track ID de QueryEstUp no coincide con el solicitado');
    }
    const bodies = root?.filter(named('RESP_BODY'), false, true) ?? [];
    const body = bodies[0];
    const count = (tag: string): number | undefined => {
      const matches = body?.filter(named(tag)) ?? [];
      if (!matches.length) return undefined;
      const value = matches[0].node.textContent?.trim() ?? '';
      return matches.length === 1 && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : NaN;
    };
    const accepted = count('ACEPTADOS');
    const rejected = count('RECHAZADOS') ?? count('NUM_DOC_RECHAZADOS');
    const repairs = count('REPAROS');
    const informed = count('INFORMADOS');
    const categories = [accepted ?? 0, rejected ?? 0, repairs ?? 0];
    const mixed = categories.filter(n => n > 0).length > 1;
    const inconsistent = bodies.length > 1 || categories.some(Number.isNaN) ||
      (informed !== undefined && categories.reduce((a, b) => a + b, 0) !== informed);

    let status: SiiSendStatusEnum;
    const hasRejectionIndicator =
      (!!glosa && /rechaz/i.test(glosa)) || /RFR|RECH|RCH/i.test(rawEstado);

    if (mixed || inconsistent) {
      // El estado del envío no permite asignar un resultado agregado a cada DTE.
      status = 'UNKNOWN';
    } else if ((rejected ?? 0) > 0 || hasRejectionIndicator) {
      status = 'RECH';
    } else if (rawEstado === 'EPR') {
      // EPR solo indica que el envío se procesó; no prueba que algún DTE se aceptara.
      status = (repairs ?? 0) > 0 && informed === repairs && accepted === 0 && rejected === 0
        ? 'RLV' : (accepted ?? 0) > 0 ? 'EPR' : 'UNKNOWN';
    } else if (rawEstado === 'REC') {
      status = 'REC';
    } else {
      status = 'UNKNOWN';
    }

    if (status === 'RECH' && glosa && /^env[ií]o procesado$/i.test(glosa)) {
      // Esta glosa describe el procesamiento del envío, no el motivo del rechazo.
      glosa = undefined;
    }

    return {
      status,
      glosa,
      detalle: status === 'RLV' && informed === 1 ? body?.filter(named('REPARO'), false, true)
        .map(entry => {
          const code = entry.find(named('CODIGO'))?.node.textContent?.trim();
          const description = entry.find(named('DESCRIPCION'))?.node.textContent?.trim();
          return [code, description].filter(Boolean).join(' — ') || entry.node.textContent?.trim() || '';
        }).filter(Boolean) : undefined,
      rawResponse: responseText
    };
  }

  public async queryDteStatus(
    params: SiiDteStatusData & { token: string; env?: SiiEnvironment }
  ): Promise<SiiDteStatusResult> {
    const soap = 'http://schemas.xmlsoap.org/soap/envelope/';
    const xsi = 'http://www.w3.org/2001/XMLSchema-instance';
    const namespace = 'http://DefaultNamespace';
    const url = `${this.getBaseUrl(params.env ?? 'CERTIFICATION')}/DTEWS/services/QueryEstDteAv`;
    const envelope = create({ version: '1.0', encoding: 'UTF-8' })
      .ele(soap, 'soapenv:Envelope')
      .att('xmlns:xsi', xsi)
      .att('xmlns:xsd', 'http://www.w3.org/2001/XMLSchema');
    const operation = envelope.ele(soap, 'soapenv:Body')
      .ele(namespace, 'sii:getEstDteAv')
      .att(soap, 'soapenv:encodingStyle', 'http://schemas.xmlsoap.org/soap/encoding/');
    const fields = {
      RutEmpresa: params.rutEmpresa,
      DvEmpresa: params.dvEmpresa,
      RutReceptor: params.rutReceptor,
      DvReceptor: params.dvReceptor,
      TipoDte: params.tipoDte,
      FolioDte: params.folioDte,
      FechaEmisionDte: params.fechaEmisionDte,
      MontoDte: params.montoDte,
      FirmaDte: params.firmaDte,
      Token: params.token
    };
    for (const [name, value] of Object.entries(fields)) {
      operation.ele(name).att(xsi, 'xsi:type', 'xsd:string').txt(value);
    }

    const response = await this.postSoap(url, envelope.end(), '""');
    try {
      const named = (name: string, namespace?: string) => ({ node }: XMLBuilder) =>
        'localName' in node && node.localName === name &&
        (namespace === undefined || ('namespaceURI' in node && node.namespaceURI === namespace));
      const body = create(response).root().find(named('Body', soap));
      const rawResponse = body?.find(named('getEstDteAvResponse'))
        ?.find(named('getEstDteAvReturn'))?.node.textContent?.trim();
      if (!rawResponse) {
        throw new SiiError('QueryEstDteAv no devolvió el XML interno esperado');
      }

      const result = create(rawResponse).root();
      const header = result.find(named('RESP_HDR'));
      const detail = result.find(named('RESP_BODY'));
      if (!header && !detail) {
        throw new SiiError('El XML de QueryEstDteAv no contiene RESP_HDR ni RESP_BODY');
      }
      const textOf = (name: string) => {
        const matching = named(name);
        return (detail?.find(matching, false, true) ?? header?.find(matching, false, true))
          ?.node.textContent ?? null;
      };

      return {
        RESP_HDR: header?.toString() ?? null,
        RESP_BODY: detail?.toString() ?? null,
        ESTADO: textOf('ESTADO'),
        GLOSA: textOf('GLOSA'),
        RECIBIDO: textOf('RECIBIDO'),
        TRACKID: textOf('TRACKID'),
        rawResponse
      };
    } catch (error) {
      if (error instanceof SiiError) throw error;
      throw new SiiError('No se pudo decodificar la respuesta XML de QueryEstDteAv');
    }
  }

  private async postSoap(
    url: string,
    envelope: string,
    action: string
  ): Promise<string> {
    let response: Response | undefined;
    try {
      response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'text/xml; charset=UTF-8',
          SOAPAction: action
        },
        body: envelope,
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      const text = await response.text();
      if (!response.ok || !text.trim() || /<!DOCTYPE/i.test(text)) {
        throw new SiiInvalidResponseError(`Respuesta SOAP inválida (HTTP ${response.status})`);
      }
      try {
        create(text).root();
      } catch {
        throw new SiiInvalidResponseError('XML SOAP inválido');
      }
      return text;
    } catch (error) {
      throw networkError(error, { phase: 'SOAP', httpStatus: response?.status });
    }
  }
}
