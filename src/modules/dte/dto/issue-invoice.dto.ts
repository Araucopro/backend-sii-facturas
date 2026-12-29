import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsISO8601,
  IsNumber,
  IsOptional,
  Max,
  Min,
  ValidateIf,
  ValidateNested
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ReceptorDto } from './receptor.dto.js';
import { InvoiceItemDto } from './invoice-item.dto.js';
import { TransporteDto } from './transporte.dto.js';
import type { SiiEnvironment } from '../../../domain/sii/values/sii-domain.types.js';

export class IssueInvoiceDto {
  @ApiPropertyOptional({
    description: '33 factura afecta o mixta, 34 factura exenta, 52 guía de despacho',
    enum: [33, 34, 52],
    default: 33
  })
  @IsOptional()
  @IsIn([33, 34, 52], { message: 'tipoDte debe ser 33, 34 o 52' })
  tipoDte?: number;

  @ApiPropertyOptional({
    description:
      'Obligatorio en DTE 52: 1 venta, 2 venta por efectuar, 3 consignación, 4 entrega gratuita, ' +
      '5 traslado interno, 6 otro traslado sin venta, 7 devolución',
    enum: [1, 2, 3, 4, 5, 6, 7]
  })
  @ValidateIf((dto: IssueInvoiceDto) => dto.tipoDte === 52 || dto.indTraslado !== undefined)
  @IsIn([1, 2, 3, 4, 5, 6, 7], { message: 'indTraslado debe estar entre 1 y 7' })
  indTraslado?: number;

  @ApiPropertyOptional({
    description: 'Solo DTE 52: 1 por el comprador, 2 por el emisor al comprador, 3 por el emisor a otro lugar',
    enum: [1, 2, 3]
  })
  @IsOptional()
  @IsIn([1, 2, 3], { message: 'tipoDespacho debe ser 1, 2 o 3' })
  tipoDespacho?: number;

  @ApiPropertyOptional({ type: () => TransporteDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => TransporteDto)
  transporte?: TransporteDto;

  @ApiPropertyOptional({
    description:
      'Fecha contable de emisión de la factura en formato ISO-8601 (por defecto fecha actual)',
    example: '2026-09-07T12:00:00.000Z'
  })
  @IsOptional()
  @IsISO8601({}, { message: 'fechaEmision debe tener formato ISO-8601 válido' })
  fechaEmision?: string;

  @ApiProperty({
    description: 'Información fiscal del cliente receptor del DTE',
    type: () => ReceptorDto
  })
  @ValidateNested()
  @Type(() => ReceptorDto)
  receptor!: ReceptorDto;

  @ApiProperty({
    description: 'Detalle de líneas de ítems facturados (mínimo 1 ítem)',
    type: () => [InvoiceItemDto]
  })
  @IsArray({ message: 'items debe ser un arreglo de ítems' })
  @ArrayMinSize(1, { message: 'Debe incluir al menos un ítem en la factura' })
  @ValidateNested({ each: true })
  @Type(() => InvoiceItemDto)
  items!: InvoiceItemDto[];

  @ApiPropertyOptional({
    description:
      'Porcentaje de IVA. En DTE 33 se usa 19 por defecto. En DTE 34 omitir o indicar 0.',
    example: 19
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'tasaIva debe ser un valor numérico' })
  @Min(0, { message: 'tasaIva no puede ser negativa' })
  @Max(100, { message: 'tasaIva no puede ser mayor a 100' })
  tasaIva?: number;

  @ApiPropertyOptional({
    description: 'Entorno de destino del SII (CERTIFICATION o PRODUCTION)',
    enum: ['CERTIFICATION', 'PRODUCTION'],
    example: 'CERTIFICATION'
  })
  @IsOptional()
  @IsIn(['CERTIFICATION', 'PRODUCTION'], {
    message: 'environment debe ser CERTIFICATION o PRODUCTION'
  })
  environment?: SiiEnvironment;

  @ApiPropertyOptional({
    description:
      'Indica si se valida estrictamente el XML DTE contra los esquemas XSD oficiales del SII (por defecto true)',
    example: true
  })
  @IsOptional()
  @IsBoolean({ message: 'validateXsd debe ser un booleano' })
  validateXsd?: boolean;
}
