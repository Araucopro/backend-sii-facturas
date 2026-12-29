import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEmail,
  IsIn,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
  ValidateNested
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { InvoiceItemDto } from './invoice-item.dto.js';
import type { SiiEnvironment } from '../../../domain/sii/values/sii-domain.types.js';

export class BoletaReceptorDto {
  @ApiPropertyOptional({ description: 'Por defecto 66666666-6', example: '11111111-1' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  rut?: string;

  @ApiPropertyOptional({ description: 'Obligatorio sobre 135 UF' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  razonSocial?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(80)
  contacto?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsEmail()
  @MaxLength(80)
  correo?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(70)
  direccion?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(20)
  comuna?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(20)
  ciudad?: string;
}

export class IssueBoletaDto {
  @ApiProperty({ description: '39 afecta o mixta, 41 exenta', enum: [39, 41] })
  @IsIn([39, 41], { message: 'tipoDte debe ser 39 o 41' })
  tipoDte!: number;

  @ApiPropertyOptional({
    description:
      'Obligatorio en DTE 39: BRUTO si precioUnitario incluye IVA, NETO si no. Omitir en DTE 41.',
    enum: ['BRUTO', 'NETO']
  })
  @ValidateIf((dto: IssueBoletaDto) => dto.tipoDte === 39 || dto.modalidadPrecio !== undefined)
  @IsIn(['BRUTO', 'NETO'], { message: 'modalidadPrecio debe ser BRUTO o NETO' })
  modalidadPrecio?: 'BRUTO' | 'NETO';

  @ApiPropertyOptional({ description: 'Fecha contable ISO-8601 (por defecto, la actual)' })
  @IsOptional()
  @IsISO8601()
  fechaEmision?: string;

  @ApiPropertyOptional({ type: () => BoletaReceptorDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => BoletaReceptorDto)
  receptor?: BoletaReceptorDto;

  @ApiProperty({ type: () => [InvoiceItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => InvoiceItemDto)
  items!: InvoiceItemDto[];

  @ApiPropertyOptional({
    description: '1 efectivo, 2 pago electrónico, 3 transferencia, 4 cheque, 5 otro. Obligatorio sobre 135 UF.',
    enum: [1, 2, 3, 4, 5]
  })
  @IsOptional()
  @IsIn([1, 2, 3, 4, 5])
  medioPago?: number;

  @ApiPropertyOptional({ enum: ['CERTIFICATION', 'PRODUCTION'] })
  @IsOptional()
  @IsIn(['CERTIFICATION', 'PRODUCTION'])
  environment?: SiiEnvironment;
}
