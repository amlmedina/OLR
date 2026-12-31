/**
 * Portal de Autofacturación - OLR Mayorista (Fase de diseño)
 *
 * Incluye simulación de protección contra fuerza bruta:
 * - Si el mismo Código OLR falla más de 5 veces desde la misma IP,
 *   se bloquea durante 15 minutos.
 * - Al integrar el backend y la base de datos, esta lógica debe
 *   replicarse del lado del servidor usando la IP real del cliente
 *   y una tabla/cache (p. ej. Redis o tabla SQL `rate_limits`).
 */

const MAX_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000; // 15 minutos
const STORAGE_KEY = 'olr_autofacturacion_attempts_v1';
const SIMULATED_IP = '189.203.45.12';
const APPS_SCRIPT_URL =
  'https://script.google.com/macros/s/AKfycbxdVrs2UJmCdgLS0WiNQ1DMt1r0N5drydCVT1pjwQeR_pq0ImH1V63bT33ZjEyT9fl9vA/exec';

// Referencias DOM
const lookupForm = document.getElementById('lookup-form');
const fiscalForm = document.getElementById('fiscal-form');
const codeInput = document.getElementById('olr-code');
const amountInput = document.getElementById('amount');
const btnValidate = document.getElementById('btn-validate');
const alertBox = document.getElementById('alert-box');
const alertTitle = document.getElementById('alert-title');
const alertMessage = document.getElementById('alert-message');
const lockTimerWrapper = document.getElementById('lock-timer-wrapper');
const lockCountdown = document.getElementById('lock-countdown');
const attemptCounter = document.getElementById('attempt-counter');
const attemptCountEl = document.getElementById('attempt-count');

let countdownInterval = null;
let lastValidated = null;
let lastValidatedList = [];
let lastInvoice = null;
let lastInvoiceList = [];

const RECAPTCHA_SITE_KEY = '6LcBi1QuAAAAAH93UzWbaoJ9OJ--CiHoarI0OjNk';

async function getRecaptchaToken(action) {
  if (typeof grecaptcha === 'undefined' || typeof grecaptcha.execute !== 'function') {
    return '';
  }
  try {
    return await new Promise((resolve) => {
      grecaptcha.ready(() => {
        grecaptcha
          .execute(RECAPTCHA_SITE_KEY, { action })
          .then(resolve)
          .catch(() => resolve(''));
      });
    });
  } catch {
    return '';
  }
}

// Agregar / quitar filas para facturar varios códigos OLR al mismo tiempo
const olrRowsContainer = document.getElementById('olr-rows');
const btnAddRow = document.getElementById('btn-add-row');
if (btnAddRow && olrRowsContainer) {
  btnAddRow.addEventListener('click', () => {
    const row = document.createElement('div');
    row.className = 'form-grid olr-row';
    row.style.marginTop = '14px';
    row.style.paddingTop = '14px';
    row.style.borderTop = '1px dashed #E2E8F0';
    row.innerHTML = `
      <div class="form-group">
        <label>Código OLR <span class="required">*</span></label>
        <input type="text" class="olr-code-input" placeholder="Ej. OLR-87654" autocomplete="off" required />
      </div>
      <div class="form-group">
        <label style="display:flex;justify-content:space-between;align-items:center;">
          <span>Monto total (MXN) <span class="required">*</span></span>
          <button type="button" class="link-btn remove-row" style="font-size:0.78rem;color:#DC2626;">Quitar</button>
        </label>
        <div class="input-prefix-wrap">
          <span class="input-prefix">$</span>
          <input type="number" class="olr-amount-input" placeholder="0.00" step="0.01" min="0.01" required />
        </div>
      </div>
    `;
    row.querySelector('.remove-row').addEventListener('click', () => row.remove());
    olrRowsContainer.appendChild(row);
  });
}

// Autollenado de datos fiscales al escribir un RFC ya registrado
const rfcInput = document.getElementById('rfc');
let lastLookedUpRfc = '';
let rfcLookupTimer = null;

async function lookupRfc() {
  const rfc = rfcInput.value.trim().toUpperCase();
  if (!/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(rfc) || rfc === lastLookedUpRfc) return;
  lastLookedUpRfc = rfc;
  try {
    const url = `${APPS_SCRIPT_URL}?action=buscarRFC&rfc=${encodeURIComponent(rfc)}`;
    const resp = await fetch(url);
    const res = await resp.json();
    if (res && res.ok && res.data) {
      if (res.data.razonSocial) document.getElementById('razon-social').value = res.data.razonSocial;
      if (res.data.regimen) document.getElementById('regimen').value = res.data.regimen;
      if (res.data.usoCfdi) document.getElementById('uso-cfdi').value = res.data.usoCfdi;
      if (res.data.cp) document.getElementById('cp').value = res.data.cp;
      if (res.data.email) document.getElementById('email').value = res.data.email;
    }
  } catch {
    // Silencioso si no hay registro previo
  }
}

if (rfcInput) {
  rfcInput.addEventListener('input', () => {
    clearTimeout(rfcLookupTimer);
    const rfc = rfcInput.value.trim().toUpperCase();
    if (rfc.length >= 12 && rfc.length <= 13) {
      rfcLookupTimer = setTimeout(lookupRfc, 250);
    } else {
      lastLookedUpRfc = '';
    }
  });
  rfcInput.addEventListener('change', lookupRfc);
  rfcInput.addEventListener('blur', lookupRfc);
}

function loadStore() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
  } catch {
    return {};
  }
}

function saveStore(store) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
}

function normalizeOlrCode(value) {
  const cleaned = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (!cleaned) return '';
  if (/^\d+$/.test(cleaned)) return `OLR-${cleaned}`;
  if (cleaned.startsWith('OLR') && /^\d+$/.test(cleaned.slice(3))) {
    return `OLR-${cleaned.slice(3)}`;
  }
  return cleaned;
}

function getKey(ip, code) {
  return `${ip}::${normalizeOlrCode(code)}`;
}

function getRecord(ip, code) {
  const store = loadStore();
  return store[getKey(ip, code)] || { attempts: 0, lockedUntil: null };
}

function setRecord(ip, code, record) {
  const store = loadStore();
  store[getKey(ip, code)] = record;
  saveStore(store);
}

function clearRecord(ip, code) {
  const store = loadStore();
  delete store[getKey(ip, code)];
  saveStore(store);
}

function formatTime(ms) {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const mins = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
  const secs = String(totalSeconds % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function hideAlert() {
  alertBox.classList.add('hidden');
  alertBox.classList.remove('error', 'locked');
  lockTimerWrapper.classList.add('hidden');
  if (countdownInterval) {
    clearInterval(countdownInterval);
    countdownInterval = null;
  }
}

function showError(title, message) {
  hideAlert();
  alertBox.classList.remove('hidden');
  alertBox.classList.add('error');
  alertTitle.textContent = title;
  alertMessage.textContent = message;
}

function showLocked(lockedUntil) {
  hideAlert();
  alertBox.classList.remove('hidden');
  alertBox.classList.add('locked');
  alertTitle.textContent = 'Código bloqueado temporalmente';
  alertMessage.textContent =
    'Se excedió el límite de 5 intentos fallidos desde tu IP para este código OLR. Por seguridad, intenta nuevamente en 15 minutos.';
  lockTimerWrapper.classList.remove('hidden');
  btnValidate.disabled = true;

  const tick = () => {
    const remaining = lockedUntil - Date.now();
    if (remaining <= 0) {
      clearRecord(SIMULATED_IP, codeInput.value);
      btnValidate.disabled = false;
      hideAlert();
      updateAttemptBadge(0);
      return;
    }
    lockCountdown.textContent = formatTime(remaining);
  };

  tick();
  countdownInterval = setInterval(tick, 1000);
}

function updateAttemptBadge() {
  // Oculto por diseño: no se muestra el contador de intentos al usuario
}

function goToStep(stepNumber) {
  document.querySelectorAll('.step-panel').forEach((panel) => {
    panel.classList.remove('active');
  });
  document.getElementById(`step-${stepNumber}`).classList.add('active');

  document.querySelectorAll('.step').forEach((stepEl) => {
    const s = Number(stepEl.dataset.step);
    stepEl.classList.remove('active', 'completed');
    if (s < stepNumber) stepEl.classList.add('completed');
    if (s === stepNumber) stepEl.classList.add('active');
  });
}

// Revisar estado de bloqueo mientras el usuario escribe un código
codeInput.addEventListener('input', () => {
  const code = codeInput.value.trim().toUpperCase();
  btnValidate.disabled = false;
  if (!code) {
    hideAlert();
    updateAttemptBadge(0);
    return;
  }
  const record = getRecord(SIMULATED_IP, code);
  if (record.lockedUntil && record.lockedUntil > Date.now()) {
    updateAttemptBadge(MAX_ATTEMPTS);
    showLocked(record.lockedUntil);
  } else {
    if (record.lockedUntil && record.lockedUntil <= Date.now()) {
      clearRecord(SIMULATED_IP, code);
      updateAttemptBadge(0);
    } else {
      updateAttemptBadge(record.attempts);
    }
    hideAlert();
  }
});

function setRowStatus(row, status, text) {
  row.classList.remove('row-ok', 'row-error', 'row-locked');
  let fb = row.querySelector('.row-feedback');
  if (!status) {
    if (fb) fb.remove();
    return;
  }
  row.classList.add(`row-${status}`);
  if (!fb) {
    fb = document.createElement('div');
    fb.className = 'row-feedback';
    row.appendChild(fb);
  }
  fb.className = `row-feedback ${status}`;
  fb.textContent = text;
}

// Validación Paso 1 (soporta 1 o varios códigos OLR con feedback por fila)
lookupForm.addEventListener('submit', async (e) => {
  e.preventDefault();

  const rowEls = Array.from(document.querySelectorAll('#olr-rows .olr-row'));
  const entries = [];
  let hasEmpty = false;

  for (const row of rowEls) {
    setRowStatus(row, null, '');
    const rawCode = row.querySelector('.olr-code-input').value;
    const rawAmount = row.querySelector('.olr-amount-input').value;
    const code = normalizeOlrCode(rawCode);
    const amount = Number.parseFloat(rawAmount);
    if (!code || Number.isNaN(amount) || amount <= 0) {
      setRowStatus(row, 'error', 'Completa el código OLR y un monto válido.');
      hasEmpty = true;
      continue;
    }
    if (entries.some((it) => it.code === code)) {
      setRowStatus(row, 'error', 'Este código está duplicado en otra fila.');
      hasEmpty = true;
      continue;
    }
    entries.push({ row, code, amount });
  }

  if (hasEmpty || entries.length === 0) {
    showError('Revisa los campos marcados', 'Corrige las filas señaladas en rojo para continuar.');
    return;
  }

  const honeypotEl = document.getElementById('website');
  const honeypot = honeypotEl ? honeypotEl.value.trim() : '';
  if (honeypot) {
    showError('No encontramos la reservación', 'Solicitud no válida.');
    return;
  }

  const originalBtnText = btnValidate.textContent;
  btnValidate.disabled = true;
  btnValidate.textContent = 'Validando...';
  hideAlert();

  const validated = [];
  let failedCount = 0;

  for (const entry of entries) {
    const rec = getRecord(SIMULATED_IP, entry.code);
    if (rec.lockedUntil && rec.lockedUntil > Date.now()) {
      setRowStatus(entry.row, 'locked', 'Bloqueado temporalmente. Intenta más tarde.');
      failedCount++;
      continue;
    }

    const recaptchaToken = await getRecaptchaToken('validar');
    let result = { ok: false, message: 'El código o el monto no coinciden.' };
    try {
      const params = new URLSearchParams({
        codigoOLR: entry.code,
        monto: String(entry.amount),
        website: honeypot,
        recaptchaToken,
      });
      const response = await fetch(`${APPS_SCRIPT_URL}?${params.toString()}`, { method: 'GET' });
      result = await response.json();
    } catch (err) {
      setRowStatus(entry.row, 'error', 'Error de conexión al validar esta fila.');
      failedCount++;
      continue;
    }

    if (result && result.yaFacturado) {
      setRowStatus(entry.row, 'error', 'Este código OLR ya fue facturado anteriormente.');
      failedCount++;
      continue;
    }

    if (!result || !result.ok || !result.data) {
      const nextAttempts = rec.attempts + 1;
      if (nextAttempts >= MAX_ATTEMPTS) {
        const lockedUntil = Date.now() + LOCK_DURATION_MS;
        setRecord(SIMULATED_IP, entry.code, { attempts: nextAttempts, lockedUntil });
        setRowStatus(entry.row, 'locked', 'Bloqueado temporalmente. Intenta más tarde.');
      } else {
        setRecord(SIMULATED_IP, entry.code, { attempts: nextAttempts, lockedUntil: null });
        setRowStatus(entry.row, 'error', 'El código OLR o el monto no coinciden.');
      }
      failedCount++;
      continue;
    }

    clearRecord(SIMULATED_IP, entry.code);
    setRowStatus(entry.row, 'ok', '✓ Reservación verificada');
    validated.push(result.data);
  }

  btnValidate.disabled = false;
  btnValidate.textContent = originalBtnText;

  if (failedCount > 0) {
    showError(
      'Revisa los códigos marcados',
      `Se validaron ${validated.length} de ${entries.length}. Corrige o quita las filas en rojo y vuelve a intentar.`
    );
    return;
  }

  lastValidatedList = validated;
  lastValidated = validated[0];
  const totalAmount = validated.reduce((sum, r) => sum + Number(r.monto || 0), 0);
  document.getElementById('summary-code').textContent =
    validated.length === 1
      ? validated[0].codigoOLR
      : validated.map((r) => r.codigoOLR).join(', ');
  document.getElementById('summary-amount').textContent =
    `$${totalAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })} MXN`;
  goToStep(2);
});

function downloadBase64File(base64, mimeType, filename) {
  if (!base64) {
    alert('Este archivo no fue devuelto por el PAC en la respuesta.');
    return;
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// Paso 2 -> Timbrado PADE (modo pruebas) -> Paso 3
fiscalForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fiscalError = document.getElementById('fiscal-error');
  const fiscalErrorMsg = document.getElementById('fiscal-error-message');
  const btnEmitir = document.getElementById('btn-emitir');

  fiscalError.classList.add('hidden');

  if (!lastValidatedList || lastValidatedList.length === 0) {
    fiscalErrorMsg.textContent = 'Primero valida tu código OLR.';
    fiscalError.classList.remove('hidden');
    return;
  }

  const rfc = document.getElementById('rfc').value.trim().toUpperCase();
  const razonSocial = document.getElementById('razon-social').value.trim().toUpperCase();
  const regimen = document.getElementById('regimen').value;
  const usoCfdi = document.getElementById('uso-cfdi').value;
  const cp = document.getElementById('cp').value.trim();
  const email = document.getElementById('email').value.trim();
  const honeypot = (document.getElementById('website') || {}).value || '';

  if (!rfc || !razonSocial || !regimen || !usoCfdi || !cp) {
    fiscalErrorMsg.textContent = 'Por favor completa todos los campos fiscales obligatorios.';
    fiscalError.classList.remove('hidden');
    return;
  }

  const originalText = btnEmitir.textContent;
  btnEmitir.disabled = true;
  const results = [];
  const errors = [];

  try {
    for (let i = 0; i < lastValidatedList.length; i++) {
      const item = lastValidatedList[i];
      btnEmitir.textContent =
        lastValidatedList.length === 1
          ? 'Generando factura...'
          : `Generando ${i + 1} de ${lastValidatedList.length}...`;

      const recaptchaToken = await getRecaptchaToken('facturar');
      const response = await fetch(APPS_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action: 'facturar',
          codigoOLR: item.codigoOLR,
          monto: item.monto,
          rfc,
          razonSocial,
          regimen,
          usoCfdi,
          cp,
          email,
          website: honeypot.trim(),
          recaptchaToken,
        }),
      });
      const result = await response.json();
      if (result && result.ok) {
        results.push(result);
      } else {
        errors.push(`${item.codigoOLR}: ${(result && result.message) || 'Error al timbrar.'}`);
      }
    }

    btnEmitir.disabled = false;
    btnEmitir.textContent = originalText;

    if (results.length === 0) {
      fiscalErrorMsg.textContent = errors.join(' | ') || 'No se pudo timbrar ninguna factura.';
      fiscalError.classList.remove('hidden');
      return;
    }

    lastInvoiceList = results;
    lastInvoice = results[0];

    const msgEl = document.getElementById('success-message');
    if (msgEl) {
      msgEl.textContent =
        results.length === 1
          ? `Folio ${results[0].folio}${results[0].modoPruebas ? ' (MODO PRUEBAS)' : ''}. Descarga tu PDF y XML aquí mismo.`
          : `Se generaron ${results.length} factura(s)${errors.length ? `. Con error: ${errors.join(' | ')}` : ''}.`;
    }

    const downloadList = document.getElementById('download-list');
    if (downloadList) {
      downloadList.innerHTML = '';
      results.forEach((inv) => {
        const row = document.createElement('div');
        row.className = 'download-actions';
        row.style.alignItems = 'center';
        const label = document.createElement('strong');
        label.textContent = inv.folio;
        label.style.marginRight = '8px';
        const btnPdf = document.createElement('button');
        btnPdf.type = 'button';
        btnPdf.className = 'btn btn-primary';
        btnPdf.textContent = 'Descargar PDF';
        btnPdf.addEventListener('click', () =>
          downloadBase64File(inv.pdfBase64, 'application/pdf', `Factura_${inv.folio}.pdf`)
        );
        const btnXml = document.createElement('button');
        btnXml.type = 'button';
        btnXml.className = 'btn btn-outline';
        btnXml.textContent = 'Descargar XML';
        btnXml.addEventListener('click', () =>
          downloadBase64File(inv.xmlBase64, 'application/xml', `Factura_${inv.folio}.xml`)
        );
        if (results.length > 1) row.appendChild(label);
        row.appendChild(btnPdf);
        row.appendChild(btnXml);
        downloadList.appendChild(row);
      });
    }

    goToStep(3);
  } catch (err) {
    btnEmitir.disabled = false;
    btnEmitir.textContent = originalText;
    fiscalErrorMsg.textContent = 'Error de conexión al generar la factura. Intenta de nuevo.';
    fiscalError.classList.remove('hidden');
  }
});

document.getElementById('btn-download-pdf').addEventListener('click', () => {
  if (!lastInvoice) return;
  downloadBase64File(
    lastInvoice.pdfBase64,
    'application/pdf',
    `Factura_${lastInvoice.folio}.pdf`
  );
});

document.getElementById('btn-download-xml').addEventListener('click', () => {
  if (!lastInvoice) return;
  downloadBase64File(
    lastInvoice.xmlBase64,
    'application/xml',
    `Factura_${lastInvoice.folio}.xml`
  );
});

document.getElementById('btn-back-1').addEventListener('click', () => goToStep(1));
document.getElementById('btn-restart').addEventListener('click', () => {
  lookupForm.reset();
  fiscalForm.reset();
  lastValidated = null;
  lastInvoice = null;
  hideAlert();
  updateAttemptBadge(0);
  goToStep(1);
});
