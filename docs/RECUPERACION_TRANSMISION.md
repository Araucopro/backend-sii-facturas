# Recuperación de una transmisión al SII

El POST comercial conserva la clave de idempotencia. La recuperación se opera desde la consola interna del backend con acceso al tenant, a MongoDB y a la autenticación fiscal. El ejecutable recibe un JSON por entrada estándar. La operación se identifica por tenant, ambiente, tipo, folio, clave original, versión `updatedAt`, intento anterior y huellas SHA-256 sobre los bytes ISO-8859-1. Las notas también comprueban la referencia, la anulación asociada y la factura o nota de origen aceptada.

| Situación guardada | Comportamiento |
|---|---|
| PERSISTED sin sobre | Comprueba DTE, TED y firma. Puede firmar únicamente el sobre después de la conciliación y autorización. |
| READY con sobre | Reutiliza ambos XML. Comprueba XSD, firmas, integridad literal, datos y remitente antes del POST. |
| SENDING tras una interrupción | Exige conciliación. Para enviar se requiere que el operador confirme que el trabajador terminó y haya transcurrido el límite total del transporte. |
| UNKNOWN / UNCERTAIN | Conserva el intento previo y sus huellas. Una consulta negativa habilita la revisión del historial oficial. |
| Track ID conocido o recuperado con DOK y RECIBIDO=SI | Devuelve el Track ID. Si lo recuperó, lo guarda para el flujo habitual de consulta de estado. |
| Aceptado, rechazo fiscal o acuse explícito de carga rechazada | Bloquea la transmisión. Un rechazo requiere revisión fiscal separada. |
| SOAP contradictorio, incompleto o fallo de consulta | Registra revisión o fallo y detiene el procedimiento. |

La reserva de la operación y cada cambio de etapa usan escrituras condicionales sobre el mismo documento con confirmación de mayoría y journal. El sobre se guarda antes de SENDING. Un corte inmediatamente después de esa escritura puede dejar SENDING aunque el servidor remoto nunca haya recibido el cuerpo. Un fallo después del POST y antes de guardar el acuse también queda cubierto por ese bloqueo.

El último intento se encuentra en `transmission`. Los anteriores se conservan en `transmissionHistory` y las consultas de conciliación en `reconciliations`. El código de sistema, la causa normalizada, el fin de escritura local, la fase, la duración, el uso del socket y los estados HTTP se registran cuando están disponibles. La duración se mide desde el inicio del intento. El código HTTP al cliente se recoge al finalizar la respuesta del servidor web. Una ejecución CLI carece de ese dato. Los intentos históricos conservan los campos disponibles en su versión de origen.

## Procedimiento posterior para certificación, folio 87

Ejecutar desde la raíz de una distribución actualizada que contenga `dist/recover-transmission.js`, en una terminal interna autorizada. Usar las credenciales del backend mediante la configuración habitual. La conexión Mongo debe corresponder al ambiente de certificación.

1. Leer la versión actual del documento y comprobar que sigue en UNKNOWN / UNCERTAIN, sin Track ID, con la clave y las huellas indicadas. Detenerse ante cualquier diferencia con la operación revisada. Revisar el historial oficial de envíos hasta la hora actual y confirmar que el proceso del intento anterior terminó. Conservar esa evidencia en el expediente del incidente.
2. Preparar en PowerShell la solicitud para la versión comprobada el 28 de diciembre. La fecha del campo `updatedAt` corresponde a la última escritura del documento.

```powershell
$env:SII_ENVIRONMENT = 'CERTIFICATION'
$solicitud = @{
  tenantId = 'tenant-77058146-K'
  environment = 'CERTIFICATION'
  tipoDte = 56
  folio = 87
  idempotencyKey = 'cert-nd56-61-85-001'
  attemptId = 'b0d3b43c-52b3-4b8a-a24d-b97f572ee3b1'
  updatedAt = '2026-12-21T20:01:46.843Z'
  expectedTotal = 11900
  originalFolio = 85
  originalTrackId = '0266285816'
  hashes = @{
    signedDteXml = '8ef617f897fc9b292835848644f9592c9b4bfe11747feb062fe11c689b803cbb'
    envioDteXml = 'dd2bf2ce658199805021725e9978c5188a4e03bf0d5959f33197a6df691bbc4e'
    tedXml = '81b903908fb432ec283b75565ec8431f86fd6cfb439a6a000aa562c2305a4f31'
  }
}
```

3. Para una **conciliación independiente**, ejecutar el comando siguiente. Esta modalidad consulta y registra su resultado. Si recupera el Track ID, continuar directamente con las consultas del paso 5. Al escribir la conciliación cambia `updatedAt`. Antes de una autorización posterior, releer la operación, contrastar todos los campos y usar la nueva versión en `$solicitud.updatedAt`. El modo autorizado también ejecuta su propia consulta previa.

```powershell
$solicitud | ConvertTo-Json -Depth 4 | node --env-file=.env dist/recover-transmission.js --reconcile
```

4. **Solo después de recibir autorización para una transmisión**, registrar el usuario operativo y la hora UTC efectiva de la comprobación manual del historial. El backend admite una antigüedad máxima de 15 minutos para esa revisión y repite la consulta individual antes de reclamar el documento. Ejecutar una vez.

```powershell
$solicitud.authorization = @{
  action = 'TRANSMIT_ONCE'
  operator = Read-Host 'Identificador del operador autorizado'
  historyCheckedAt = Read-Host 'Hora UTC de la revisión del historial oficial en formato ISO 8601'
  previousWorkerStopped = $true
  historyHasNoUpload = $true
}
$solicitud | ConvertTo-Json -Depth 4 | node --env-file=.env dist/recover-transmission.js --authorize-once
```

5. Con el Track ID guardado, usar el header `x-tenant-id: tenant-77058146-K` y el backend configurado en CERTIFICATION. Consultar `GET /invoices/87/status?tipoDte=56`, `GET /invoices/87/status/advanced?tipoDte=56` y `GET /invoices/85/cancellation?tipoDte=61&environment=CERTIFICATION`. Un timeout, una desconexión, un resultado ambiguo o una discrepancia requieren volver a conciliación. La clave de idempotencia comercial y el folio siguen identificando el documento original.

## Configuración y límites operativos

| Variable | Valor predeterminado | Alcance |
|---|---:|---|
| SII_UPLOAD_CONNECT_MS | 10000 | Resolución y conexión TCP |
| SII_UPLOAD_TLS_MS | 15000 | Negociación TLS |
| SII_UPLOAD_RESPONSE_MS | 60000 | Escritura del cuerpo y lectura del acuse |
| SII_UPLOAD_TOTAL_MS | 90000 | Límite total de la operación HTTPS |
| SII_TIMEOUT_MS | 30000 | SOAP, incluida la lectura de la respuesta |

DTEUpload abre un socket TLS nuevo por POST. El fin de escritura local solo describe lo observado por Node. La confirmación fiscal procede del SII. El control de acceso y la identidad del operador de consola dependen de los permisos del despliegue. Un fallo del proceso puede impedir el registro del evento HTTP de finalización. La resolución de ese caso depende del estado persistido y de la conciliación. Planificar capacidad para el historial embebido y el límite de tamaño de documentos de MongoDB. Documentos históricos sin ambiente verificable o con XML, TED o referencias inconsistentes requieren revisión manual.

## Simulación del 28 de diciembre de 2026

Con copias obtenidas en lectura de certificación, se ejecutaron el caso de recuperación, la verificación de XML y el gateway hasta el multipart. La consulta FAU, la revisión del operador, la autenticación y el acuse fueron simulados. El adaptador de carga capturó el archivo y comprobó igualdad de bytes con el sobre persistido. El repositorio aplicó las transiciones a una copia en memoria. Se observó una consulta simulada, una carga simulada y un intento anterior archivado. La repetición con la misma versión quedó bloqueada. Una segunda lectura confirmó igualdad de los registros consultados, las tres huellas anteriores y el contador CAF en 87. El documento real permaneció UNKNOWN / UNCERTAIN, sin Track ID.
