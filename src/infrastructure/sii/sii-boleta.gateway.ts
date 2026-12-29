import { SiiSeedSigner } from '../crypto/sii-seed-signer.js';
import { SiiTokenCache } from './sii-token-cache.js';
import {
  DteUploadTransport,
  networkError,
  type UploadTransport
} from './dte-upload-transport.js';
import type { DigitalCertificate } from '../../domain/certificate/values/digital-certificate.vo.js';
import {
  SiiAuthenticationError,
  SiiInvalidResponseError,
  SiiSubmissionError
} from '../../domain/sii/errors/sii-domain.error.js';
import type { SiiEnvironment } from '../../domain/sii/values/sii-domain.types.js';
import type { Rut } from '../../domain/shared/rut.vo.js';

// Servidores de la API de boletas (OpenAPI "API SII" 1.0.5).
const HOSTS = {
  CERTIFICATION: { api: 'https://apicert.sii.cl', upload: 'https://pangal.sii.cl' },
  PRODUCTION: { api: 'https://api.sii.cl', upload: 'https://rahue.sii.cl' }
} as const;
const PATH = '/recursos/v1/boleta.electronica';
const USER_AGENT = 'Mozilla/4.0 ( compatible; PROG 1.0; Windows NT)';
// Respuestas que garantizan que el envío no quedó recibido.
const NOT_RECEIVED = [400, 401, 405];

export interface BoletaUploadResult {
  trackId: string;
  rawResponse: string;
}

export class BoletaNotReceivedError extends SiiSubmissionError {}

export interface SiiBoletaPort {
  getToken(tenantId: string, environment: SiiEnvironment, certificate: DigitalCertificate): Promise<string>;
  upload(request: {
    tenantId: string; environment: SiiEnvironment; token: string;
    rutSender: Rut; rutCompany: Rut; fileName: string; xml: string;
  }): Promise<BoletaUploadResult>;
  queryEnvio(environment: SiiEnvironment, token: string, rutEmisor: string, trackId: string): Promise<Record<string, unknown>>;
  queryBoleta(request: {
    environment: SiiEnvironment; token: string; rutEmisor: string; tipoDte: number; folio: number;
    rutReceptor: string; monto: number; fechaEmision: string;
  }): Promise<Record<string, unknown>>;
}

export class SiiBoletaGateway implements SiiBoletaPort {
  constructor(
    private readonly transport: UploadTransport = new DteUploadTransport(),
    private readonly http: typeof fetch = fetch,
    private readonly timeoutMs = 30000,
    // Caché propia: el token de boletas no sirve para DTE ni viceversa.
    private readonly tokens = new SiiTokenCache()
  ) {}

  public async getToken(
    tenantId: string, environment: SiiEnvironment, certificate: DigitalCertificate
  ): Promise<string> {
    const cached = this.tokens.get(tenantId, environment);
    if (cached) return cached;
    const base = `${HOSTS[environment].api}${PATH}`;
    const seed = await this.request(`${base}.semilla`, { headers: { Accept: 'application/xml' } });
    const semilla = seed.match(/<SEMILLA>\s*([^<\s]+)\s*<\/SEMILLA>/)?.[1];
    if (!semilla) throw new SiiAuthenticationError('El SII no entregó semilla de boletas');
    const answer = await this.request(`${base}.token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/xml', Accept: 'application/xml' },
      body: SiiSeedSigner.sign(semilla, certificate, { emptyUri: true })
    });
    const token = answer.match(/<TOKEN>\s*([^<\s]+)\s*<\/TOKEN>/)?.[1];
    if (!token) {
      const estado = answer.match(/<ESTADO>\s*([^<]*)<\/ESTADO>/)?.[1] ?? '?';
      const glosa = answer.match(/<GLOSA>\s*([^<]*)<\/GLOSA>/)?.[1] ?? '';
      throw new SiiAuthenticationError(`Token de boletas rechazado (${estado}) ${glosa}`.trim());
    }
    this.tokens.set(tenantId, environment, token);
    return token;
  }

  public async upload(request: Parameters<SiiBoletaPort['upload']>[0]): Promise<BoletaUploadResult> {
    const form = new FormData();
    const [sender, senderDv] = request.rutSender.toCanonical().split('-');
    const [company, companyDv] = request.rutCompany.toCanonical().split('-');
    form.append('rutSender', sender);
    form.append('dvSender', senderDv);
    form.append('rutCompany', company);
    form.append('dvCompany', companyDv);
    form.append(
      'archivo',
      new Blob([Buffer.from(request.xml, 'latin1')], { type: 'text/xml' }),
      request.fileName
    );
    const response = await this.transport.post(
      `${HOSTS[request.environment].upload}${PATH}.envio`, form,
      { Cookie: `TOKEN=${request.token}`, 'User-Agent': USER_AGENT, Accept: 'application/json' }
    );
    if (response.status === 401) this.tokens.invalidate(request.tenantId, request.environment);
    if (NOT_RECEIVED.includes(response.status)) {
      throw new BoletaNotReceivedError(
        `Carga de boleta rechazada (HTTP ${response.status})`, String(response.status), response.text
      );
    }
    // Se lee como texto para conservar los 15 dígitos del Track ID.
    const trackId = response.text.match(/"trackid"\s*:\s*"?([1-9]\d*)/i)?.[1];
    if (response.status !== 200 || !trackId) {
      throw new SiiSubmissionError(
        `Respuesta de carga sin acuse (HTTP ${response.status})`, undefined, response.text
      );
    }
    return { trackId, rawResponse: response.text };
  }

  public queryEnvio(environment: SiiEnvironment, token: string, rutEmisor: string, trackId: string) {
    return this.getJson(environment, token, `.envio/${rutEmisor}-${trackId}`);
  }

  public queryBoleta(request: Parameters<SiiBoletaPort['queryBoleta']>[0]) {
    const [rutReceptor, dvReceptor] = request.rutReceptor.split('-');
    const query = new URLSearchParams({
      rut_receptor: rutReceptor,
      dv_receptor: dvReceptor,
      monto: String(request.monto),
      fechaEmision: request.fechaEmision.split('-').reverse().join('-')
    });
    return this.getJson(
      request.environment, request.token,
      `/${request.rutEmisor}-${request.tipoDte}-${request.folio}/estado?${query}`
    );
  }

  private async getJson(environment: SiiEnvironment, token: string, suffix: string) {
    const text = await this.request(`${HOSTS[environment].api}${PATH}${suffix}`, {
      headers: { Cookie: `TOKEN=${token}`, Accept: 'application/json' }
    });
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new SiiInvalidResponseError('La consulta de boletas no devolvió JSON');
    }
  }

  private async request(url: string, init: RequestInit): Promise<string> {
    let response: Response;
    let text: string;
    try {
      response = await this.http(url, {
        ...init,
        headers: { 'User-Agent': USER_AGENT, ...(init.headers as Record<string, string>) },
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      text = await response.text();
    } catch (error) {
      throw networkError(error, { phase: 'HEADERS', bodyBytes: 0, localWriteFinished: false });
    }
    if (!response.ok) {
      throw new SiiInvalidResponseError(`La API de boletas respondió HTTP ${response.status}`);
    }
    return text;
  }
}
