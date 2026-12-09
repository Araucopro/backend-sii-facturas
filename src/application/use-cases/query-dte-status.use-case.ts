import { FiscalValidationError } from '../../domain/dte/errors/fiscal-domain.error.js';
import type { SiiDteStatusGateway } from '../../domain/sii/ports/sii-gateway.port.js';
import type { SiiDteStatusResult } from '../../domain/sii/values/sii-domain.types.js';
import { readVerifiedDteQueryData } from '../../infrastructure/xml/signed-dte-query-data.js';
import type { AuthenticateSiiUseCase } from './authenticate-sii.use-case.js';

export interface QueryDteStatusDto {
  tenantId: string;
  tipoDte: number;
  folio: number;
  signedDteXml?: string;
  envioDteXml?: string;
}

export class QueryDteStatusUseCase {
  private readonly authenticateSii: Pick<AuthenticateSiiUseCase, 'execute'>;
  private readonly gateway: SiiDteStatusGateway;

  constructor(
    authenticateSii: Pick<AuthenticateSiiUseCase, 'execute'>,
    gateway: SiiDteStatusGateway
  ) {
    this.authenticateSii = authenticateSii;
    this.gateway = gateway;
  }

  public async execute(dto: QueryDteStatusDto): Promise<SiiDteStatusResult> {
    if (!dto.signedDteXml || !dto.envioDteXml) {
      throw new FiscalValidationError('La consulta requiere el DTE firmado y su sobre EnvioDTE guardado');
    }

    const data = readVerifiedDteQueryData(
      dto.signedDteXml, dto.envioDteXml, dto.tipoDte, dto.folio
    );
    const { token } = await this.authenticateSii.execute({
      tenantId: dto.tenantId,
      environment: 'CERTIFICATION'
    });
    return this.gateway.queryDteStatus({ ...data, token });
  }
}
