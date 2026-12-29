import { IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

const optionalText = (max: number) => (target: object, key: string) => {
  ApiPropertyOptional({ maxLength: max })(target, key);
  IsOptional()(target, key);
  IsString()(target, key);
  MaxLength(max)(target, key);
};

export class TransporteDto {
  @optionalText(8) patente?: string;
  @optionalText(10) rutTransportista?: string;
  @optionalText(10) rutChofer?: string;
  @optionalText(30) nombreChofer?: string;
  @optionalText(70) dirDestino?: string;
  @optionalText(20) cmnaDestino?: string;
  @optionalText(20) ciudadDestino?: string;
}
