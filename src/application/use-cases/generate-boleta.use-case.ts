import crypto from 'node:crypto';
import { Boleta, type CreateBoletaProps } from '../../domain/dte/entities/boleta.entity.js';
import { FiscalValidationError } from '../../domain/dte/errors/fiscal-domain.error.js';
import { NoActiveCertificateError } from '../../domain/certificate/errors/certificate-domain.error.js';
import type { CertificateRepository } from '../../domain/certificate/ports/certificate.repository.js';
import type { FolioRepository } from '../../domain/folio/ports/folio.repository.js';
import { configuredCafEnvironment } from '../../domain/folio/caf-environment.js';
import { resolveCaratulaResolucion } from '../../domain/sii/values/certification-caratula.js';
import type { DigitalCertificate } from '../../domain/certificate/values/digital-certificate.vo.js';
import type { SiiEnvironment } from '../../domain/sii/values/sii-domain.types.js';
import { TedSigner } from '../../infrastructure/crypto/ted-signer.js';
import { DteSigner } from '../../infrastructure/crypto/dte-signer.js';
import { BoletaXmlRenderer } from '../../infrastructure/xml/boleta-xml-renderer.js';
import { EnvioBoletaBuilder } from '../../infrastructure/xml/envio-boleta-builder.js';
import { XsdValidator } from '../../infrastructure/xml/xsd-validator.js';

export interface GenerateBoletaResult {
  boleta: Boleta;
  folio: number;
  signedDteXml: string;
  envioBoletaXml: string;
}

export interface PreparedBoleta {
  boleta: Boleta;
  certificate: DigitalCertificate;
  environment: SiiEnvironment;
  fchResol: string;
  nroResol: number;
}

/**
 * Genera y verifica en memoria una boleta y su sobre. No persiste ni transmite:
 * cada generación consume un folio, por lo que se expone solo mediante
 * IssueBoletaUseCase, que aporta persistencia e idempotencia.
 */
export class GenerateBoletaUseCase {
  constructor(
    private readonly folioRepository: FolioRepository,
    private readonly certificateRepository: CertificateRepository
  ) {}

  public async execute(input: CreateBoletaProps): Promise<GenerateBoletaResult> {
    return this.generate(await this.prepare(input));
  }

  public async prepare(input: CreateBoletaProps): Promise<PreparedBoleta> {
    // 1. Todo lo que puede rechazarse sin CAF se valida antes de reservar folio.
    const environment = input.environment ?? configuredCafEnvironment();
    const boleta = Boleta.create({ ...input, environment });
    const { fchResol, nroResol } = resolveCaratulaResolucion(environment, boleta.emisor);
    const certificate = await this.certificateRepository.findActiveCertificate(boleta.tenantId);
    if (!certificate) {
      throw new NoActiveCertificateError(boleta.tenantId);
    }
    certificate.validateValidity(boleta.tenantId);
    return { boleta, certificate, environment, fchResol, nroResol };
  }

  public async generate(prepared: PreparedBoleta): Promise<GenerateBoletaResult> {
    const { boleta, certificate, environment, fchResol, nroResol } = prepared;

    // 2. Reserva atómica del folio.
    const { folio, caf } = await this.folioRepository.allocateNextFolio(
      boleta.tenantId,
      boleta.tipoDte,
      environment,
      boleta.emisor.rut.toCanonical()
    );
    if (caf.tipoDte.code !== boleta.tipoDte.code || caf.tenantId !== boleta.tenantId ||
        caf.rutEmisor.toCanonical() !== boleta.emisor.rut.toCanonical()) {
      throw new FiscalValidationError('El CAF asignado no corresponde a la boleta');
    }
    boleta.assignFolio(folio);

    // 3. Timbre, XML y firma individual.
    const ted = TedSigner.generateAndSign(boleta, caf);
    const cafPublicKey = crypto.createPublicKey(caf.clavePrivadaPem)
      .export({ type: 'spki', format: 'pem' }).toString();
    if (!TedSigner.verify(ted.rawXml, cafPublicKey)) {
      throw new FiscalValidationError('El timbre de la boleta no supera la verificación');
    }
    const documentId = `F${folio}T${boleta.tipoDte.code}`;
    const signedDteXml = DteSigner.sign(
      BoletaXmlRenderer.render(boleta, ted.rawXml), certificate, documentId
    );
    if (!DteSigner.verify(signedDteXml, documentId)) {
      throw new FiscalValidationError('La firma de la boleta no supera la verificación');
    }
    GenerateBoletaUseCase.assertValid('boleta', await XsdValidator.validateBoleta(signedDteXml));

    // 4. Un sobre por boleta: una sola correspondencia entre envío y folio.
    const envioBoletaXml = EnvioBoletaBuilder.buildAndSign([signedDteXml], certificate, {
      rutEmisor: boleta.emisor.rut,
      rutEnvia: certificate.rutTitular,
      fchResol,
      nroResol
    });
    GenerateBoletaUseCase.assertValid(
      'EnvioBOLETA', await XsdValidator.validateEnvioBoleta(envioBoletaXml)
    );
    EnvioBoletaBuilder.validateSignatures(envioBoletaXml, [documentId]);

    return { boleta, folio, signedDteXml, envioBoletaXml };
  }

  private static assertValid(name: string, result: { isValid: boolean; errors: string[] }): void {
    if (!result.isValid) {
      throw new FiscalValidationError(`XSD de ${name} inválido: ${result.errors.join('; ')}`);
    }
  }
}
