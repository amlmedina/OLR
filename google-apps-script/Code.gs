/**
 * Google Apps Script - API de Validación y Facturación CFDI 4.0 (PADE)
 * Portal de Autofacturación - OLR Mayorista
 */

// ======================================================
// 1. CONFIGURACIÓN
// ======================================================
const SHEET_ID = '1uauLtgcOFg0Gp9432TEzVqZ01M8OrulQSb_DWxeNW-M';
const SHEET_GID = 1735569208;
const SHEET_NAME = 'Reservas';
const LOG_SHEET_NAME = 'Facturas_Emitidas';
const CLIENTES_SHEET_NAME = 'Clientes_Fiscales';
const RECAPTCHA_MIN_SCORE = 0.5;

// Índices 0-based: Columna C = 2, Columna AC = 28
const IDX_CODIGO = 2;
const IDX_MONTO = 28;
const MONTO_TOLERANCIA = 1.00;

// MODO PRUEBAS ACTIVADO (no timbra facturas reales ante el SAT)
const MODO_PRUEBAS = true;

// Se recomienda guardar credenciales en:
// Configuración del proyecto -> Propiedades del script
// (PADE_USUARIO, PADE_PASSWORD, PADE_CONTRATO, PADE_KEY_PASS)
const CONFIG = {
  usuario: getProp_('PADE_USUARIO', 'alex@indipris.com'),
  password: getProp_('PADE_PASSWORD', 'REEMPLAZAR_PASSWORD'),
  contrato: getProp_('PADE_CONTRATO', '121bdb30-9c5f-4877-a2dc-c0b4cee41218'),
  keyPass: getProp_('PADE_KEY_PASS', 'REEMPLAZAR_KEY_PASS'),
  nombreArchivoCer: '00001000000710118349.cer.txt',
  nombreArchivoKey: 'CSD_Indipris_ITR2407167T9_20240913_220945.key.txt',
  rfcEmisor: 'ITR2407167T9',
  razonSocialEmisor: 'INDIPRIS TRAVEL',
  cpEmisor: '52764',
  regimenEmisor: '601',
};

function getProp_(key, fallback) {
  try {
    return PropertiesService.getScriptProperties().getProperty(key) || fallback;
  } catch (e) {
    return fallback;
  }
}

// ======================================================
// 2. HELPERS
// ======================================================
function getTargetSheet_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const byName = ss.getSheetByName(SHEET_NAME);
  if (byName) return byName;
  const sheets = ss.getSheets();
  return sheets.find((s) => s.getSheetId() === SHEET_GID) || sheets[0];
}

function normalizeCode_(value) {
  const cleaned = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (!cleaned) return '';
  if (/^\d+$/.test(cleaned)) return 'OLR-' + cleaned;
  if (cleaned.startsWith('OLR') && /^\d+$/.test(cleaned.slice(3))) {
    return 'OLR-' + cleaned.slice(3);
  }
  return cleaned;
}

function normalizeAmount_(value) {
  const cleaned = String(value || '').replace(/[^0-9.-]/g, '');
  const num = parseFloat(cleaned);
  return Number.isNaN(num) ? null : num;
}

function escapeXml_(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateLogSheet_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let sheet = ss.getSheetByName(LOG_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(LOG_SHEET_NAME);
    sheet.appendRow([
      'Fecha',
      'Código OLR',
      'UUID',
      'RFC',
      'Razón Social',
      'Total',
      'Modo',
    ]);
  }
  return sheet;
}

function buscarFacturaExistente_(codigo) {
  const norm = normalizeCode_(codigo);
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sheet = ss.getSheetByName(LOG_SHEET_NAME);
  if (!sheet) return null;

  const values = sheet.getDataRange().getValues();
  for (let i = 1; i < values.length; i++) {
    const rowCode = normalizeCode_(values[i][1]);
    const rowModo = String(values[i][6] || '').toUpperCase();
    // En producción solo bloquea facturas PRODUCCION; en pruebas bloquea cualquiera
    if (rowCode === norm && (MODO_PRUEBAS || rowModo === 'PRODUCCION')) {
      return {
        fecha: values[i][0],
        codigoOLR: rowCode,
        uuid: values[i][2],
        rfc: values[i][3],
        total: values[i][5],
        modo: rowModo,
      };
    }
  }
  return null;
}

function getOrCreateClientesSheet_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let sheet = ss.getSheetByName(CLIENTES_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(CLIENTES_SHEET_NAME);
    sheet.appendRow([
      'RFC',
      'Razón Social',
      'Régimen Fiscal',
      'Uso CFDI',
      'CP',
      'Email',
      'Actualizado',
    ]);
  }
  return sheet;
}

function buscarClientePorRfc_(rawRfc) {
  const rfc = String(rawRfc || '').toUpperCase().trim();
  if (!/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(rfc)) {
    return { ok: false, message: 'RFC inválido.' };
  }
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sheet = ss.getSheetByName(CLIENTES_SHEET_NAME);
  if (!sheet) return { ok: false, message: 'Sin registros.' };

  const values = sheet.getDataRange().getValues();
  for (let i = 1; i < values.length; i++) {
    if (String(values[i][0] || '').toUpperCase().trim() === rfc) {
      return {
        ok: true,
        data: {
          rfc: rfc,
          razonSocial: String(values[i][1] || ''),
          regimen: String(values[i][2] || ''),
          usoCfdi: String(values[i][3] || ''),
          cp: String(values[i][4] || ''),
          email: String(values[i][5] || ''),
        },
      };
    }
  }
  return { ok: false, message: 'Cliente no encontrado.' };
}

function guardarClienteFiscal_(datos, email) {
  const sheet = getOrCreateClientesSheet_();
  const rfc = String(datos.rfcCliente || '').toUpperCase().trim();
  const now = Utilities.formatDate(new Date(), 'GMT-6', 'yyyy-MM-dd HH:mm:ss');
  const values = sheet.getDataRange().getValues();

  for (let i = 1; i < values.length; i++) {
    if (String(values[i][0] || '').toUpperCase().trim() === rfc) {
      sheet.getRange(i + 1, 2, 1, 6).setValues([[
        datos.nombreCliente,
        datos.regimenFiscalCliente,
        datos.usoCfdi,
        datos.cpCliente,
        email || '',
        now,
      ]]);
      return;
    }
  }
  sheet.appendRow([
    rfc,
    datos.nombreCliente,
    datos.regimenFiscalCliente,
    datos.usoCfdi,
    datos.cpCliente,
    email || '',
    now,
  ]);
}

function registrarFacturaEmitida_(datos, uuid) {
  const sheet = getOrCreateLogSheet_();
  sheet.appendRow([
    Utilities.formatDate(new Date(), 'GMT-6', 'yyyy-MM-dd HH:mm:ss'),
    datos.folio,
    uuid,
    datos.rfcCliente,
    datos.nombreCliente,
    datos.total,
    MODO_PRUEBAS ? 'PRUEBAS' : 'PRODUCCION',
  ]);
}

// ======================================================
// 3. BÚSQUEDA EN HOJA "Reservas"
// ======================================================
function buscarReservacion_(rawCodigo, rawMonto) {
  const codigo = normalizeCode_(rawCodigo);
  const monto = normalizeAmount_(rawMonto);

  if (!codigo || monto === null || monto <= 0) {
    return { ok: false, message: 'Datos inválidos.' };
  }

  const sheet = getTargetSheet_();
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) {
    return { ok: false, message: 'No hay registros disponibles.' };
  }

  for (let i = 1; i < values.length; i++) {
    const rowCode = normalizeCode_(values[i][IDX_CODIGO]);
    const rowAmount = normalizeAmount_(values[i][IDX_MONTO]);

    if (rowCode === codigo && rowAmount !== null && Math.abs(rowAmount - monto) <= MONTO_TOLERANCIA) {
      const previa = buscarFacturaExistente_(rowCode);
      if (previa) {
        return {
          ok: false,
          yaFacturado: true,
          message: 'Este código OLR ya fue facturado anteriormente. Si necesitas una copia, contacta a soporte.',
        };
      }
      return {
        ok: true,
        data: {
          codigoOLR: rowCode,
          monto: rowAmount,
        },
      };
    }
  }

  return { ok: false, message: 'Reservación no encontrada.' };
}

// ======================================================
// 4. ENDPOINTS WEB (GET / POST)
// ======================================================
function verificarRecaptcha_(token) {
  const secret = getProp_('RECAPTCHA_SECRET_KEY', '');
  if (!secret) {
    // Si aún no configuras RECAPTCHA_SECRET_KEY en Propiedades del script, no bloquea
    return { ok: true };
  }
  if (!token) {
    return { ok: false, message: 'Por favor completa la verificación "No soy un robot".' };
  }
  const resp = UrlFetchApp.fetch('https://www.google.com/recaptcha/api/siteverify', {
    method: 'post',
    payload: { secret: secret, response: token },
    muteHttpExceptions: true,
  });
  const data = JSON.parse(resp.getContentText() || '{}');
  if (!data.success) {
    return { ok: false, message: 'Verificación de seguridad inválida. Intenta de nuevo.' };
  }
  if (typeof data.score === 'number' && data.score < RECAPTCHA_MIN_SCORE) {
    return { ok: false, message: 'Solicitud bloqueada por verificación de seguridad.' };
  }
  return { ok: true };
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    if (params.action === 'buscarRFC') {
      return jsonResponse_(buscarClientePorRfc_(params.rfc));
    }
    if (!params.codigoOLR && !params.monto) {
      return jsonResponse_({ ok: true, status: 'API OLR activa', modoPruebas: MODO_PRUEBAS });
    }
    // 1) Honeypot anti-bots
    if (params.website && String(params.website).trim() !== '') {
      return jsonResponse_({ ok: false, message: 'Solicitud rechazada.' });
    }
    // 2) reCAPTCHA v2 (se activa en cuanto agregues RECAPTCHA_SECRET_KEY en Propiedades del script)
    const captcha = verificarRecaptcha_(params.recaptchaToken || '');
    if (!captcha.ok) {
      return jsonResponse_({ ok: false, message: captcha.message });
    }
    return jsonResponse_(buscarReservacion_(params.codigoOLR, params.monto));
  } catch (err) {
    return jsonResponse_({ ok: false, message: 'Error al consultar la información.' });
  }
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');

    // Acción: facturar (timbrado PADE CFDI 4.0)
    if (body.action === 'facturar') {
      // 0.1) Honeypot y reCAPTCHA v3 también en doPost
      if (body.website && String(body.website).trim() !== '') {
        return jsonResponse_({ ok: false, message: 'Solicitud rechazada.' });
      }
      const captcha = verificarRecaptcha_(body.recaptchaToken || '');
      if (!captcha.ok) {
        return jsonResponse_({ ok: false, message: captcha.message });
      }

      // 0.2) Validación de formato fiscal en servidor
      const rfcCheck = String(body.rfc || '').toUpperCase().trim();
      const cpCheck = String(body.cp || '').trim();
      if (!/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(rfcCheck)) {
        return jsonResponse_({ ok: false, message: 'El RFC no tiene un formato válido.' });
      }
      if (!/^\d{5}$/.test(cpCheck)) {
        return jsonResponse_({ ok: false, message: 'El Código Postal debe ser de 5 dígitos.' });
      }

      const codigoNorm = normalizeCode_(body.codigoOLR);
      const cache = CacheService.getScriptCache();
      const olrLockKey = 'LOCK_OLR_' + codigoNorm;
      const scriptLock = LockService.getScriptLock();

      // 0) Lock global corto (hasta 10s) para evitar colisión simultánea
      if (!scriptLock.tryLock(10000)) {
        return jsonResponse_({
          ok: false,
          message: 'El sistema está procesando otra solicitud. Por favor intenta en unos segundos.',
        });
      }

      try {
        // 0.5) Lock temporal por código OLR (timeout automático de 120s)
        if (cache.get(olrLockKey)) {
          return jsonResponse_({
            ok: false,
            message: 'Este código OLR ya se está facturando en este momento. Espera un momento e intenta de nuevo.',
          });
        }
        cache.put(olrLockKey, 'LOCKED', 120);
      } finally {
        scriptLock.releaseLock();
      }

      try {
        // 1) Re-validar reservación directamente en la hoja
        const validacion = buscarReservacion_(body.codigoOLR, body.monto);
        if (!validacion.ok) {
          return jsonResponse_({ ok: false, message: validacion.message });
        }

        // 1.5) Evitar doble facturación (activo tanto en PRUEBAS como en PRODUCCIÓN)
        const previa = buscarFacturaExistente_(validacion.data.codigoOLR);
        if (previa) {
          return jsonResponse_({
            ok: false,
            yaFacturado: true,
            message: 'Este código OLR ya fue facturado anteriormente. Si necesitas una copia, contacta a soporte.',
          });
        }

        // 2) Desglosar IVA 16% del total cobrado en Columna AC
        const total = Number(validacion.data.monto);
        const subtotal = Number((total / 1.16).toFixed(2));
        const iva = Number((total - subtotal).toFixed(2));

        const datosFactura = {
          folio: validacion.data.codigoOLR,
          rfcCliente: String(body.rfc || 'XAXX010101000').toUpperCase().trim(),
          nombreCliente: String(body.razonSocial || 'PUBLICO EN GENERAL').toUpperCase().trim(),
          cpCliente: String(body.cp || CONFIG.cpEmisor).trim(),
          regimenFiscalCliente: String(body.regimen || '616').split(' ')[0].trim(),
          usoCfdi: String(body.usoCfdi || 'S01').split(' ')[0].trim(),
          formaPago: String(body.formaPago || '03').split(' ')[0].padStart(2, '0'),
          metodoPago: String(body.metodoPago || 'PUE').split(' ')[0].trim(),
          descripcion: `Servicios de viaje - Reservación ${validacion.data.codigoOLR}`,
          claveSat: '80141628',
          claveUnidad: 'E48',
          precioUnitario: subtotal.toFixed(2),
          importe: subtotal.toFixed(2),
          iva: iva.toFixed(2),
          total: total.toFixed(2),
          objetoImp: '02',
        };

        const res = ejecutarTimbradoPADE_(datosFactura);
        if (!res.exito) {
          return jsonResponse_({ ok: false, message: res.mensajeRaw });
        }

        // 3) Registrar factura en "Facturas_Emitidas" y guardar datos en "Clientes_Fiscales"
        try {
          registrarFacturaEmitida_(datosFactura, res.uuid);
          guardarClienteFiscal_(datosFactura, body.email || '');
        } catch (logErr) {
          Logger.log('Error registrando factura/cliente: ' + logErr);
        }

        return jsonResponse_({
          ok: true,
          modoPruebas: MODO_PRUEBAS,
          uuid: res.uuid,
          folio: datosFactura.folio,
          total: datosFactura.total,
          pdfBase64: res.pdfBase64 || '',
          xmlBase64: res.xmlBase64 || '',
        });
      } finally {
        // Liberar siempre el bloqueo temporal del OLR al terminar (éxito o error)
        cache.remove(olrLockKey);
      }
    }

    // Acción por defecto: solo validar reservación
    return jsonResponse_(buscarReservacion_(body.codigoOLR, body.monto));
  } catch (err) {
    return jsonResponse_({ ok: false, message: 'Error en servidor: ' + err.toString() });
  }
}

// ======================================================
// 5. TIMBRADO PADE CFDI 4.0
// ======================================================
function ejecutarTimbradoPADE_(datos) {
  try {
    const filesCer = DriveApp.getFilesByName(CONFIG.nombreArchivoCer);
    const filesKey = DriveApp.getFilesByName(CONFIG.nombreArchivoKey);
    if (!filesCer.hasNext() || !filesKey.hasNext()) {
      return { exito: false, mensajeRaw: 'Certificados CSD (.cer.txt / .key.txt) no encontrados en Drive.' };
    }

    const certBase64 = filesCer.next().getBlob().getDataAsString();
    const keyBase64 = filesKey.next().getBlob().getDataAsString();
    const noCert = CONFIG.nombreArchivoCer.split('.')[0];

    const fechaBase = new Date();
    fechaBase.setMinutes(fechaBase.getMinutes() - 10);
    const fechaSAT = Utilities.formatDate(fechaBase, 'GMT-6', "yyyy-MM-dd'T'HH:mm:ss");

    const xmlString = `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante
  xmlns:cfdi="http://www.sat.gob.mx/cfd/4"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xsi:schemaLocation="http://www.sat.gob.mx/cfd/4 http://www.sat.gob.mx/sitio_internet/cfd/4/cfdv40.xsd"
  Version="4.0" Serie="F" Folio="${escapeXml_(datos.folio)}" Fecha="${fechaSAT}"
  Sello="" NoCertificado="${noCert}" Certificado=""
  SubTotal="${datos.importe}" Moneda="MXN" Total="${datos.total}" TipoDeComprobante="I"
  MetodoPago="${datos.metodoPago}" FormaPago="${datos.formaPago}" LugarExpedicion="${CONFIG.cpEmisor}" Exportacion="01">
  <cfdi:Emisor Rfc="${CONFIG.rfcEmisor}" Nombre="${escapeXml_(CONFIG.razonSocialEmisor)}" RegimenFiscal="${CONFIG.regimenEmisor}"/>
  <cfdi:Receptor Rfc="${escapeXml_(datos.rfcCliente)}" Nombre="${escapeXml_(datos.nombreCliente)}" DomicilioFiscalReceptor="${escapeXml_(datos.cpCliente)}" RegimenFiscalReceptor="${datos.regimenFiscalCliente}" UsoCFDI="${datos.usoCfdi}"/>
  <cfdi:Conceptos>
    <cfdi:Concepto ClaveProdServ="${datos.claveSat}" Cantidad="1.00" ClaveUnidad="${datos.claveUnidad}" Descripcion="${escapeXml_(datos.descripcion)}" ValorUnitario="${datos.precioUnitario}" Importe="${datos.importe}" ObjetoImp="${datos.objetoImp}">
      <cfdi:Impuestos>
        <cfdi:Traslados>
          <cfdi:Traslado Base="${datos.importe}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${datos.iva}"/>
        </cfdi:Traslados>
      </cfdi:Impuestos>
    </cfdi:Concepto>
  </cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="${datos.iva}">
    <cfdi:Traslados>
      <cfdi:Traslado Base="${datos.importe}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${datos.iva}"/>
    </cfdi:Traslados>
  </cfdi:Impuestos>
</cfdi:Comprobante>`;

    const url = 'https://timbrado.pade.mx/servicio/rest/timbrado40/timbrarCfdi?contrato=' + CONFIG.contrato;
    const body = {
      xmlBase64: Utilities.base64Encode(xmlString, Utilities.Charset.UTF_8),
      contrato: CONFIG.contrato,
      certBase64: certBase64,
      keyBase64: keyBase64,
      keyPass: CONFIG.keyPass,
      prueba: MODO_PRUEBAS,
      opciones: ['GENERAR_PDF', 'RESPUESTA_JSON', 'CALCULAR_SELLO'],
    };

    const opciones = {
      method: 'POST',
      contentType: 'application/json',
      headers: {
        Authorization: 'Basic ' + Utilities.base64Encode(CONFIG.usuario + ':' + CONFIG.password),
      },
      payload: JSON.stringify(body),
      muteHttpExceptions: true,
    };

    const respuesta = UrlFetchApp.fetch(url, opciones);
    const json = JSON.parse(respuesta.getContentText());
    const res = json.servicioTimbrado || json;

    let uuidEncontrado = res.uuid || res.UUID || res.FolioFiscal || res.folioUUID;

    if (res.codigo === 0 || res.codigo === '0' || res.timbradoOk === true) {
      if (!uuidEncontrado && res.xmlBase64) {
        try {
          const xmlDecoded = Utilities.newBlob(Utilities.base64Decode(res.xmlBase64)).getDataAsString();
          const match = xmlDecoded.match(/UUID="([^"]+)"/);
          if (match) uuidEncontrado = match[1];
        } catch (e) {}
      }
      if (!uuidEncontrado) uuidEncontrado = 'PRUEBA_' + Date.now();

      return {
        exito: true,
        uuid: uuidEncontrado,
        pdfBase64: res.pdfBase64 || res.pdf || '',
        xmlBase64: res.xmlBase64 || '',
        mensajeRaw: 'OK',
      };
    }

    const errorMsg = res.mensaje || res.message || res.error || 'Error desconocido';
    const errorCode = res.codigo || res.code || 'Sin código';
    return { exito: false, mensajeRaw: 'Error PADE [' + errorCode + ']: ' + errorMsg };
  } catch (err) {
    return { exito: false, mensajeRaw: 'Crash: ' + err.toString() };
  }
}

// Prueba rápida desde el editor de Apps Script
function testConfig() {
  const sheet = getTargetSheet_();
  Logger.log('Hoja seleccionada: ' + sheet.getName());
  Logger.log('Modo pruebas: ' + MODO_PRUEBAS);
}

// Ejecuta esta función UNA VEZ desde el editor para autorizar Drive y UrlFetchApp (PADE)
function autorizarDrive() {
  const cer = DriveApp.getFilesByName(CONFIG.nombreArchivoCer).hasNext();
  const key = DriveApp.getFilesByName(CONFIG.nombreArchivoKey).hasNext();
  const res = UrlFetchApp.fetch('https://timbrado.pade.mx', { muteHttpExceptions: true });
  Logger.log('Certificado encontrado: ' + cer);
  Logger.log('Llave encontrada: ' + key);
  Logger.log('Conexión PADE HTTP: ' + res.getResponseCode());
}
