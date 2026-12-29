import {
  Body, Controller, Get, Header, HttpException, HttpStatus, NotFoundException, Param,
  ParseIntPipe, Post, Query, Res, StreamableFile, Inject
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { IssueBoletaDto } from './dto/issue-boleta.dto.js';
import { TenantId } from '../../infrastructure/http/decorators/tenant-id.decorator.js';
import { IdempotencyKey } from '../../infrastructure/http/decorators/idempotency-key.decorator.js';
import { IssueBoletaUseCase } from '../../application/use-cases/issue-boleta.use-case.js';
import { QueryBoletaStatusUseCase } from '../../application/use-cases/query-boleta-status.use-case.js';
import { ISSUER_REPOSITORY_TOKEN, type IssuerRepository } from '../../domain/dte/ports/issuer.repository.js';
import {
  BOLETA_REPOSITORY_TOKEN, type BoletaRecord, type BoletaRepository
} from '../../domain/dte/ports/boleta.repository.js';
import { TipoDte } from '../../domain/dte/values/dte-type.vo.js';
import { Money } from '../../domain/shared/money.vo.js';
import { Rut } from '../../domain/shared/rut.vo.js';
import { configuredCafEnvironment } from '../../domain/folio/caf-environment.js';

// Sin BOLETA_VALOR_UF se usa un piso inferior a la UF real: el umbral de 135 UF
// queda más estricto, nunca más permisivo.
const UF_PISO = '35000';

const response = (record: BoletaRecord, isDuplicate: boolean) => ({
  tipoDte: record.tipoDte, folio: record.folio, trackId: record.trackId ?? '',
  estado: record.estado, isDuplicate, totales: record.totales,
  ...(record.reason ? { motivo: record.reason } : {})
});

@ApiTags('boletas')
@Controller('boletas')
export class BoletasController {
  constructor(
    private readonly issueBoleta: IssueBoletaUseCase,
    private readonly queryStatus: QueryBoletaStatusUseCase,
    @Inject(ISSUER_REPOSITORY_TOKEN) private readonly issuers: IssuerRepository,
    @Inject(BOLETA_REPOSITORY_TOKEN) private readonly boletas: BoletaRepository
  ) {}

  @Post()
  @ApiOperation({ summary: 'Emitir y enviar una boleta electrónica (39 o 41)' })
  public async issue(
    @TenantId() tenantId: string,
    @IdempotencyKey() idempotencyKey: string | undefined,
    @Body() dto: IssueBoletaDto,
    @Res({ passthrough: true }) res: Response
  ) {
    const emisor = await this.issuers.findByTenantId(tenantId);
    if (!emisor) {
      throw new HttpException(
        `El emisor fiscal no ha sido configurado para el tenant '${tenantId}'`,
        HttpStatus.PRECONDITION_FAILED
      );
    }
    const date = dto.fechaEmision;
    const result = await this.issueBoleta.execute({
      tenantId,
      tipoDte: TipoDte.of(dto.tipoDte),
      environment: dto.environment,
      fechaEmision: date
        ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T12:00:00Z` : date)
        : new Date(),
      emisor,
      receptor: dto.receptor && { ...dto.receptor, rut: dto.receptor.rut ? Rut.of(dto.receptor.rut) : undefined },
      items: dto.items.map((item) => ({
        linea: item.linea,
        nombre: item.nombre,
        descripcion: item.descripcion || undefined,
        cantidad: Money.fromDecimal(item.cantidad),
        precioUnitario: Money.fromDecimal(item.precioUnitario),
        esExento: item.esExento,
        descuentoPct: item.descuentoPct,
        descuentoMonto: item.descuentoMonto ? Money.fromDecimal(item.descuentoMonto) : undefined
      })),
      modalidadPrecio: dto.modalidadPrecio,
      medioPago: dto.medioPago,
      rutProveedorSoftware: process.env.BOLETA_RUT_PROVEEDOR_SW
        ? Rut.of(process.env.BOLETA_RUT_PROVEEDOR_SW) : emisor.rut,
      valorUf: process.env.BOLETA_VALOR_UF || UF_PISO
    }, idempotencyKey, dto);
    res.status(result.isDuplicate ? HttpStatus.OK : HttpStatus.CREATED);
    return response(result.record, result.isDuplicate);
  }

  @Post(':folio/send')
  @ApiOperation({ summary: 'Enviar una boleta guardada que el SII no recibió' })
  public async send(
    @TenantId() tenantId: string,
    @Param('folio', ParseIntPipe) folio: number,
    @Query('tipoDte', ParseIntPipe) tipoDte: number
  ) {
    return response(await this.issueBoleta.send(tenantId, tipoDte, folio), false);
  }

  @Get(':folio/status')
  @ApiOperation({ summary: 'Consultar envío y boleta en el SII' })
  public status(
    @TenantId() tenantId: string,
    @Param('folio', ParseIntPipe) folio: number,
    @Query('tipoDte', ParseIntPipe) tipoDte: number
  ) {
    return this.queryStatus.execute(tenantId, tipoDte, folio);
  }

  @Get(':folio/envio')
  @Header('Content-Type', 'application/xml; charset=ISO-8859-1')
  @ApiOperation({ summary: 'Descargar el sobre EnvioBOLETA firmado' })
  public async envio(
    @TenantId() tenantId: string,
    @Param('folio', ParseIntPipe) folio: number,
    @Query('tipoDte', ParseIntPipe) tipoDte: number
  ) {
    const record = await this.boletas.findByFolio(tenantId, configuredCafEnvironment(), tipoDte, folio);
    if (!record?.envioBoletaXml) throw new NotFoundException('La boleta no tiene sobre firmado');
    return new StreamableFile(Buffer.from(record.envioBoletaXml, 'latin1'));
  }
}
