# Boletas electrónicas DTE 39 y 41 — fase 1

Fecha: 29-12-2026. Alcance: generación y verificación local. No hay gateway REST, persistencia, endpoint, migración de índices, consumo de folios reales ni transmisión al SII.

## Qué quedó implementado

| Área | Archivos |
| --- | --- |
| Tipos 39 y 41 | `src/domain/dte/values/dte-type.vo.ts` |
| Reglas y totales de boleta | `src/domain/dte/entities/boleta.entity.ts`, `src/domain/dte/values/boleta-totals.vo.ts` |
| DTO (contrato de facturas sin cambios) | `src/modules/dte/dto/issue-boleta.dto.ts` |
| Selección de CAF por `<TD>` | `src/infrastructure/persistence/mongo/mongo-folio.repository.ts` |
| XML, sobre y XSD | `boleta-xml-renderer.ts`, `envio-boleta-builder.ts`, `xsd-validator.ts` |
| Orquestación en memoria | `src/application/use-cases/generate-boleta.use-case.ts` |

Cambios en código compartido con facturas y notas:

- `envio-dte-builder.ts`: la extracción de fragmentos y la firma de `SetDTE` pasaron a métodos reutilizables con el nombre de la raíz como parámetro.
- `ted-signer.ts`: acepta una interfaz estructural en lugar de `Invoice`. El algoritmo no cambia.
- `TipoDte` acepta 39 y 41, por lo que la importación y consulta de CAF existentes ya admiten esos tipos.

## Reglas aplicadas (Formato de Boletas v4.2, 08-09-2025)

- `IndServicio=3`. `IndMntNeto=2` solo en modalidad neta.
- DTE 39: modalidad `BRUTO` o `NETO` obligatoria, IVA 19 %, neto positivo. DTE 41: sin modalidad y todas las líneas con `esExento=true` e `IndExe=1`.
- Sin RUT de receptor se usa 66666666-6.
- Monto total estrictamente mayor que 135 UF: RUT real, nombre y medio de pago.
- `RUTProvSW` obligatorio.
- Descuentos por línea en pesos enteros; se rechaza un porcentaje y un monto que no coincidan.

Decisión del responsable del proyecto: en modalidad bruta, `IVA = total afecto − neto`, para que el total sea el precio cobrado. Puede diferir en $1 de 19 % × neto (ejemplo: $9.999 → neto 8403, IVA 1596).

## Integridad

Para los cuatro casos se verificó: XSD de la boleta (contra `BOLETADefType`) y del sobre; `FRMT` del TED; CAF copiado literal; firma del DTE extraído del sobre en ISO-8859-1; firma de `SetDTE`; rechazo ante alteración del contenido. Las firmas se comprueban con las mismas bibliotecas que las generan; no hay validación por un tercero ni por el SII.

## Validaciones antes de reservar folio

Reglas de la boleta, largos y caracteres ISO-8859-1, resolución de la carátula y certificado vigente. Hay 22 casos inválidos que comprueban que el contador no se toca. La validación XSD ocurre después de reservar, porque requiere folio, timbre y firma.

## Resultados

- Antes de los cambios: 40 archivos, 275/275 pruebas.
- Después: 41 archivos, 310/310 pruebas, incluidas las regresiones de 33, 34, 56 y 61.
- Build y lint no se ejecutaron. Tampoco una comprobación de tipos separada; vitest no verifica tipos.

## XML para revisión

En `informes/boletas-fase1/xml/`: `DTE39-bruto`, `DTE39-mixto`, `DTE39-neto` y `DTE41-exento`, cada uno individual y como `EnvioBOLETA-…`. Usan CAF y certificado sintéticos: no tienen valor tributario. Se regeneran con `BOLETA_XML_DIR=informes/boletas-fase1/xml npm test`.

## Pendiente antes de certificar

1. **Persistencia e idempotencia.** El caso de uso no debe exponerse hasta tenerlas: cada ejecución consume un folio.
2. **Origen de la UF y del RUT del proveedor de software.** El caso de uso los recibe como datos del servidor; falta definir de dónde salen. Se asumió la UF del día de emisión; en el formato no se identificó qué día aplica.
3. **`<RSR>` vacío** en el TED cuando no hay nombre de receptor. El XSD lo acepta; confirmar en certificación.
4. **Representación impresa:** sobre 135 UF el contacto del receptor debe imprimirse. No se implementó PDF de boletas.
5. **Fuera de alcance:** descuentos o recargos globales, `IndExe` 2 y 6, servicios periódicos, códigos de ítem y unidad de medida.
6. **Procedencia de los XSD.** Los archivos de `docs/schemas-boleta/` ya estaban en el repositorio; no se contrastaron con el ZIP oficial. SHA-256:
   - `EnvioBOLETA_v11.xsd`: `e0fbbaf70b0ac8ea2c0ac2310edac41bdd3773cef20fccf6d97e5b92ebeedaa9`
   - `xmldsignature_v10.xsd`: `427e3225cd379ae92bae464b892dbf964665af92d453ac61774cffab38b95edb` (idéntico al de facturas)

## Hallazgos en facturas

- **Corregido:** `invoices.controller.ts` solo descartaba `descuentoMonto: 0` en el DTE 34. En un DTE 33 con `descuentoPct > 0` y `descuentoMonto: 0`, el descuento aplicado era cero y el XML igualmente informaba `DescuentoPct`. Los documentos ya emitidos no cambian. Con la prueba nueva, la suite queda en 312/312.
- **Pendiente:** `invoice-item.entity.ts` calcula el porcentaje en coma flotante y trunca a 6 decimales (`33.3/100` → `0.332999`), lo que puede desviar pesos en montos grandes.
