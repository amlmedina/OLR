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
  'https://script.google.com/macros/s/AKfycbwYzfFh1AYVnhOTh2yZRnj_aIdY1S9lRoA6O3AxWxS6PqpKCRdLdpoQ76igcxatF_cNXg/exec';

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
let lastInvoice = null;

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

// Validación Paso 1
lookupForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = normalizeOlrCode(codeInput.value);
  const amount = Number.parseFloat(amountInput.value);

  if (!code || Number.isNaN(amount) || amount <= 0) {
    showError('Campos incompletos', 'Por favor ingresa un código OLR y un monto válido.');
    return;
  }

  const record = getRecord(SIMULATED_IP, code);

  // Verificar si está bloqueado actualmente
  if (record.lockedUntil && record.lockedUntil > Date.now()) {
    showLocked(record.lockedUntil);
    return;
  }

  // Verificar Honeypot (si un bot llenó el campo oculto, rechazar)
  const honeypotEl = document.getElementById('website');
  const honeypot = honeypotEl ? honeypotEl.value.trim() : '';
  if (honeypot) {
    showError('No encontramos la reservación', 'Solicitud no válida.');
    return;
  }

  // Obtener token de Google reCAPTCHA v3 (invisible)
  let recaptchaToken = '';
  if (typeof grecaptcha !== 'undefined' && typeof grecaptcha.execute === 'function') {
    try {
      recaptchaToken = await new Promise((resolve) => {
        grecaptcha.ready(() => {
          grecaptcha
            .execute('6LcBi1QuAAAAAH93UzWbaoJ9OJ--CiHoarI0OjNk', { action: 'validar' })
            .then(resolve)
            .catch(() => resolve(''));
        });
      });
    } catch {
      recaptchaToken = '';
    }
  }

  const originalBtnText = btnValidate.textContent;
  btnValidate.disabled = true;
  btnValidate.textContent = 'Validando...';
  hideAlert();

  let result = { ok: false, message: 'No encontramos la reservación.' };
  try {
    const params = new URLSearchParams({
      codigoOLR: code,
      monto: String(amount),
      website: honeypot,
      recaptchaToken,
    });
    const url = `${APPS_SCRIPT_URL}?${params.toString()}`;
    const response = await fetch(url, { method: 'GET' });
    result = await response.json();
  } catch (err) {
    btnValidate.disabled = false;
    btnValidate.textContent = originalBtnText;
    showError(
      'Error de conexión',
      'No se pudo validar tu reservación en este momento. Intenta nuevamente.'
    );
    return;
  }

  btnValidate.disabled = false;
  btnValidate.textContent = originalBtnText;

  if (result && result.ok && result.data) {
    clearRecord(SIMULATED_IP, code);
    hideAlert();
    updateAttemptBadge(0);
    lastValidated = result.data;
    document.getElementById('summary-code').textContent = result.data.codigoOLR;
    document.getElementById('summary-amount').textContent =
      `$${Number(result.data.monto).toLocaleString('es-MX', { minimumFractionDigits: 2 })} MXN`;
    goToStep(2);
    return;
  }

  // Registrar intento fallido
  const nextAttempts = record.attempts + 1;
  if (nextAttempts >= MAX_ATTEMPTS) {
    const lockedUntil = Date.now() + LOCK_DURATION_MS;
    setRecord(SIMULATED_IP, code, { attempts: nextAttempts, lockedUntil });
    updateAttemptBadge(MAX_ATTEMPTS);
    showLocked(lockedUntil);
  } else {
    setRecord(SIMULATED_IP, code, { attempts: nextAttempts, lockedUntil: null });
    updateAttemptBadge(nextAttempts);
    const remaining = MAX_ATTEMPTS - nextAttempts;
    showError(
      'No encontramos la reservación',
      `${result.message || 'El código OLR o el monto no coinciden.'} Te quedan ${remaining} ${remaining === 1 ? 'intento' : 'intentos'
      } antes del bloqueo de 15 minutos.`
    );
  }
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

  if (!lastValidated) {
    fiscalErrorMsg.textContent = 'Primero valida tu código OLR.';
    fiscalError.classList.remove('hidden');
    return;
  }

  const rfc = document.getElementById('rfc').value.trim().toUpperCase();
  const razonSocial = document.getElementById('razon-social').value.trim().toUpperCase();
  const regimen = document.getElementById('regimen').value;
  const usoCfdi = document.getElementById('uso-cfdi').value;
  const cp = document.getElementById('cp').value.trim();

  if (!rfc || !razonSocial || !regimen || !usoCfdi || !cp) {
    fiscalErrorMsg.textContent = 'Por favor completa todos los campos fiscales obligatorios.';
    fiscalError.classList.remove('hidden');
    return;
  }

  const originalText = btnEmitir.textContent;
  btnEmitir.disabled = true;
  btnEmitir.textContent = 'Generando factura...';

  try {
    const response = await fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'facturar',
        codigoOLR: lastValidated.codigoOLR,
        monto: lastValidated.monto,
        rfc,
        razonSocial,
        regimen,
        usoCfdi,
        cp,
      }),
    });
    const result = await response.json();

    btnEmitir.disabled = false;
    btnEmitir.textContent = originalText;

    if (!result || !result.ok) {
      fiscalErrorMsg.textContent = (result && result.message) || 'No se pudo timbrar la factura.';
      fiscalError.classList.remove('hidden');
      return;
    }

    lastInvoice = result;
    const msgEl = document.getElementById('success-message');
    if (msgEl) {
      msgEl.textContent = `Folio ${result.folio} · UUID: ${result.uuid}${result.modoPruebas ? ' (MODO PRUEBAS)' : ''}. Descarga tu PDF y XML aquí mismo.`;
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
