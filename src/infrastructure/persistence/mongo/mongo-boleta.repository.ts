import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import type {
  BoletaEstado,
  BoletaRecord,
  BoletaRepository
} from '../../../domain/dte/ports/boleta.repository.js';
import type { SiiEnvironment } from '../../../domain/sii/values/sii-domain.types.js';

@Injectable()
export class MongoBoletaRepository implements BoletaRepository {
  constructor(@InjectModel('Boleta') private readonly model: Model<BoletaRecord>) {}

  public async reserve(record: BoletaRecord) {
    try {
      await this.model.create(record);
      return { record, created: true };
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const existing = await this.findByKey(record.tenantId, record.environment, record.idempotencyKey);
      if (!existing) throw error;
      return { record: existing, created: false };
    }
  }

  public findByKey(tenantId: string, environment: SiiEnvironment, key: string) {
    return this.model
      .findOne({ tenantId, environment, idempotencyKey: key })
      .lean<BoletaRecord>().exec();
  }

  public findByFolio(tenantId: string, environment: SiiEnvironment, tipoDte: number, folio: number) {
    return this.model
      .findOne({ tenantId, environment, tipoDte, folio })
      .lean<BoletaRecord>().exec();
  }

  public async update(
    record: BoletaRecord,
    expected: readonly BoletaEstado[],
    changes: Partial<BoletaRecord>
  ): Promise<boolean> {
    const result = await this.model.updateOne(
      {
        tenantId: record.tenantId,
        environment: record.environment,
        idempotencyKey: record.idempotencyKey,
        estado: { $in: [...expected] }
      },
      { $set: changes }
    );
    return result.matchedCount === 1;
  }
}
