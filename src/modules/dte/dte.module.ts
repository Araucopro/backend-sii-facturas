import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { InvoiceSchema } from '../../infrastructure/persistence/mongo/schemas/invoice.schema.js';
import { CancellationSchema } from '../../infrastructure/persistence/mongo/schemas/cancellation.schema.js';
import { MongoCancellationRepository } from '../../infrastructure/persistence/mongo/mongo-cancellation.repository.js';
import {
  CANCELLATION_REPOSITORY_TOKEN, type CancellationRepository
} from '../../domain/dte/ports/cancellation.repository.js';
import { CancelInvoiceUseCase } from '../../application/use-cases/cancel-invoice.use-case.js';
import { CancellationsController } from './cancellations.controller.js';
import { IssuerSchema } from '../../infrastructure/persistence/mongo/schemas/issuer.schema.js';
import { CertificateModule } from '../certificate/certificate.module.js';
import { FolioModule } from '../folio/folio.module.js';
import { SiiModule } from '../sii/sii.module.js';
import {
  CERTIFICATE_REPOSITORY_TOKEN,
  CertificateRepository
} from '../../domain/certificate/ports/certificate.repository.js';
import {
  FOLIO_REPOSITORY_TOKEN,
  FolioRepository
} from '../../domain/folio/ports/folio.repository.js';
import {
  INVOICE_REPOSITORY_TOKEN,
  InvoiceRepository,
  TransmissionRepository
} from '../../domain/dte/ports/invoice.repository.js';
import { ISSUER_REPOSITORY_TOKEN } from '../../domain/dte/ports/issuer.repository.js';
import { MongoInvoiceRepository } from '../../infrastructure/persistence/mongo/mongo-invoice.repository.js';
import { MongoIssuerRepository } from '../../infrastructure/persistence/mongo/mongo-issuer.repository.js';
import { StampInvoiceUseCase } from '../../application/use-cases/stamp-invoice.use-case.js';
import { BuildDteXmlUseCase } from '../../application/use-cases/build-dte-xml.use-case.js';
import { SignDteUseCase } from '../../application/use-cases/sign-dte.use-case.js';
import { CreateEnvioDteUseCase } from '../../application/use-cases/create-envio-dte.use-case.js';
import { SubmitEnvioDteUseCase } from '../../application/use-cases/submit-envio-dte.use-case.js';
import { IssueInvoiceUseCase } from '../../application/use-cases/issue-invoice.use-case.js';
import { GenerateDtePdfUseCase } from '../../application/use-cases/generate-dte-pdf.use-case.js';
import { InvoicesController } from './invoices.controller.js';
import { TenantsController } from './tenants.controller.js';
import { ConfigService } from '@nestjs/config';
import { BoletasController } from './boletas.controller.js';
import { BoletaSchema } from '../../infrastructure/persistence/mongo/schemas/boleta.schema.js';
import { MongoBoletaRepository } from '../../infrastructure/persistence/mongo/mongo-boleta.repository.js';
import { BOLETA_REPOSITORY_TOKEN, type BoletaRepository } from '../../domain/dte/ports/boleta.repository.js';
import { GenerateBoletaUseCase } from '../../application/use-cases/generate-boleta.use-case.js';
import { IssueBoletaUseCase } from '../../application/use-cases/issue-boleta.use-case.js';
import { QueryBoletaStatusUseCase } from '../../application/use-cases/query-boleta-status.use-case.js';
import { SiiBoletaGateway } from '../../infrastructure/sii/sii-boleta.gateway.js';
import { DteUploadTransport, siiTimeouts } from '../../infrastructure/sii/dte-upload-transport.js';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: 'Invoice', schema: InvoiceSchema },
      { name: 'InvoiceCancellation', schema: CancellationSchema },
      { name: 'Issuer', schema: IssuerSchema },
      { name: 'Boleta', schema: BoletaSchema }
    ]),
    CertificateModule,
    FolioModule,
    forwardRef(() => SiiModule)
  ],
  controllers: [InvoicesController, TenantsController, CancellationsController, BoletasController],
  providers: [
    { provide: BOLETA_REPOSITORY_TOKEN, useClass: MongoBoletaRepository },
    {
      provide: SiiBoletaGateway,
      useFactory: (config?: ConfigService) => {
        const { timeoutMs, limits } = siiTimeouts(key => config?.get(key));
        return new SiiBoletaGateway(new DteUploadTransport(limits), fetch, timeoutMs);
      },
      inject: [{ token: ConfigService, optional: true }]
    },
    {
      provide: IssueBoletaUseCase,
      useFactory: (
        boletas: BoletaRepository, certificates: CertificateRepository,
        folios: FolioRepository, sii: SiiBoletaGateway
      ) => new IssueBoletaUseCase(
        boletas, certificates, new GenerateBoletaUseCase(folios, certificates), sii
      ),
      inject: [BOLETA_REPOSITORY_TOKEN, CERTIFICATE_REPOSITORY_TOKEN, FOLIO_REPOSITORY_TOKEN, SiiBoletaGateway]
    },
    {
      provide: QueryBoletaStatusUseCase,
      useFactory: (boletas: BoletaRepository, certificates: CertificateRepository, sii: SiiBoletaGateway) =>
        new QueryBoletaStatusUseCase(boletas, certificates, sii),
      inject: [BOLETA_REPOSITORY_TOKEN, CERTIFICATE_REPOSITORY_TOKEN, SiiBoletaGateway]
    },
    {
      provide: CANCELLATION_REPOSITORY_TOKEN,
      useClass: MongoCancellationRepository
    },
    {
      provide: CancelInvoiceUseCase,
      useFactory: (invoices: InvoiceRepository, cancellations: CancellationRepository, issuer: IssueInvoiceUseCase) =>
        new CancelInvoiceUseCase(invoices, cancellations, issuer),
      inject: [INVOICE_REPOSITORY_TOKEN, CANCELLATION_REPOSITORY_TOKEN, IssueInvoiceUseCase]
    },
    {
      provide: INVOICE_REPOSITORY_TOKEN,
      useClass: MongoInvoiceRepository
    },
    {
      provide: ISSUER_REPOSITORY_TOKEN,
      useClass: MongoIssuerRepository
    },
    {
      provide: StampInvoiceUseCase,
      useClass: StampInvoiceUseCase
    },
    {
      provide: BuildDteXmlUseCase,
      useClass: BuildDteXmlUseCase
    },
    {
      provide: SignDteUseCase,
      useFactory: (certRepo: CertificateRepository) =>
        new SignDteUseCase(certRepo),
      inject: [CERTIFICATE_REPOSITORY_TOKEN]
    },
    {
      provide: CreateEnvioDteUseCase,
      useFactory: (certRepo: CertificateRepository) =>
        new CreateEnvioDteUseCase(certRepo),
      inject: [CERTIFICATE_REPOSITORY_TOKEN]
    },
    {
      provide: IssueInvoiceUseCase,
      useFactory: (
        folioRepo: FolioRepository,
        certRepo: CertificateRepository,
        invRepo: TransmissionRepository,
        stampInvoiceUseCase: StampInvoiceUseCase,
        buildDteXmlUseCase: BuildDteXmlUseCase,
        signDteUseCase: SignDteUseCase,
        createEnvioDteUseCase: CreateEnvioDteUseCase,
        submitEnvioDteUseCase: SubmitEnvioDteUseCase
      ) =>
        new IssueInvoiceUseCase(
          folioRepo,
          certRepo,
          invRepo,
          stampInvoiceUseCase,
          buildDteXmlUseCase,
          signDteUseCase,
          createEnvioDteUseCase,
          submitEnvioDteUseCase
        ),
      inject: [
        FOLIO_REPOSITORY_TOKEN,
        CERTIFICATE_REPOSITORY_TOKEN,
        INVOICE_REPOSITORY_TOKEN,
        StampInvoiceUseCase,
        BuildDteXmlUseCase,
        SignDteUseCase,
        CreateEnvioDteUseCase,
        SubmitEnvioDteUseCase
      ]
    },
    {
      provide: GenerateDtePdfUseCase,
      useFactory: (invRepo: InvoiceRepository) =>
        new GenerateDtePdfUseCase(invRepo),
      inject: [INVOICE_REPOSITORY_TOKEN]
    }
  ],
  exports: [
    INVOICE_REPOSITORY_TOKEN,
    ISSUER_REPOSITORY_TOKEN,
    StampInvoiceUseCase,
    BuildDteXmlUseCase,
    SignDteUseCase,
    CreateEnvioDteUseCase,
    IssueInvoiceUseCase,
    GenerateDtePdfUseCase,
    MongooseModule
  ]
})
export class DteModule {}
