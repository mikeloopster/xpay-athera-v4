import { hasValidCallbackToken, hasValidPaymentClientAccess, isAdminAuthenticated } from '../auth.js';
import {
  getCredentialStatus,
  loadConfig,
  resolveCallbackUrl,
} from '../config.js';
import { DarajaError, initiateDarajaStkPush } from '../daraja.js';
import {
  countTransactionsForPhoneSince,
  createTransaction,
  getTransactionByCheckoutId,
  insertWebhookLog,
  processStkCallbackAtomic,
  toPublicTransaction,
  type StoredTransaction,
} from '../db.js';
import { sanitizeDarajaText, sanitizeDisplayText, withApi } from '../http.js';
import {
  STK_PHONE_MAX_REQUESTS,
  STK_PHONE_WINDOW_MS,
  statusIpLimiter,
  stkIpLimiter,
  stkPhoneLimiter,
} from '../rateLimit.js';
import {
  FEE_RECIPIENT_LABEL,
  MAX_AMOUNT_KES,
  MIN_AMOUNT_KES,
  calculateTieredFee,
  normalizeKenyanPhone,
} from '../../shared/fees.js';

const CHECKOUT_ID_RE = /^[A-Za-z0-9_-]{6,120}$/;

function extractCallbackMetadata(items: unknown): {
  paidAmount: number | null;
  mpesaReceiptNumber: string | null;
  mpesaTransactionDate: string | null;
} {
  let paidAmount: number | null = null;
  let mpesaReceiptNumber: string | null = null;
  let mpesaTransactionDate: string | null = null;

  if (!Array.isArray(items)) {
    return { paidAmount, mpesaReceiptNumber, mpesaTransactionDate };
  }

  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const record = item as Record<string, unknown>;
    const name = typeof record.Name === 'string' ? record.Name : '';
    const value = record.Value;

    if (name === 'Amount' && (typeof value === 'number' || typeof value === 'string')) {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) {
        paidAmount = parsed;
      }
    } else if (name === 'MpesaReceiptNumber' && typeof value === 'string' && value.trim()) {
      mpesaReceiptNumber = value.trim().slice(0, 64);
    } else if (name === 'TransactionDate' && (typeof value === 'number' || typeof value === 'string')) {
      mpesaTransactionDate = String(value).trim().slice(0, 32);
    }
  }

  return { paidAmount, mpesaReceiptNumber, mpesaTransactionDate };
}

/** POST /api/payments/stk-push - normalises phone, adds the tiered fee, calls Daraja, records the ledger row. */
export const stkPushRoute = withApi({ methods: ['POST'], cors: 'payment' }, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  if (!(await hasValidPaymentClientAccess(req))) {
    res.status(401).json({ error: 'Valid X-API-Key or Bearer authorization is required.' });
    return;
  }

  const ipCheck = stkIpLimiter.check(req.ip);
  if (!ipCheck.allowed) {
    res.setHeader('Retry-After', String(ipCheck.retryAfterSec));
    res.status(429).json({
      error: 'Too many STK Push requests from this IP. Please retry shortly.',
      retryAfterSec: ipCheck.retryAfterSec,
    });
    return;
  }

  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    res.status(400).json({ error: 'Request body must be a JSON object.' });
    return;
  }

  const body = req.body as Record<string, unknown>;
  const normalizedPhone = normalizeKenyanPhone(body.phone);
  if (!normalizedPhone) {
    res.status(400).json({
      error: 'Phone number must be a valid Kenyan M-Pesa number (2547XXXXXXXX or 2541XXXXXXXX).',
    });
    return;
  }

  const rawAmount = typeof body.amount === 'string' ? Number(body.amount.trim()) : Number(body.amount);
  if (!Number.isFinite(rawAmount) || rawAmount < MIN_AMOUNT_KES || rawAmount > MAX_AMOUNT_KES) {
    res.status(400).json({
      error: `Amount must be a number between KES ${MIN_AMOUNT_KES} and KES ${MAX_AMOUNT_KES.toLocaleString('en-KE')}.`,
    });
    return;
  }

  const phoneCheck = stkPhoneLimiter.check(normalizedPhone);
  if (!phoneCheck.allowed) {
    res.setHeader('Retry-After', String(phoneCheck.retryAfterSec));
    res.status(429).json({
      error: 'Too many STK Push prompts sent to this phone number. Please wait before retrying.',
      retryAfterSec: phoneCheck.retryAfterSec,
    });
    return;
  }

  // Durable per-phone limit (in-memory limiters are per serverless instance). If the database is
  // unreachable this throws BEFORE any prompt is sent, so we never charge what we cannot record.
  const recentForPhone = await countTransactionsForPhoneSince(
    normalizedPhone,
    new Date(Date.now() - STK_PHONE_WINDOW_MS).toISOString(),
  );
  if (recentForPhone >= STK_PHONE_MAX_REQUESTS) {
    const retryAfterSec = Math.ceil(STK_PHONE_WINDOW_MS / 1000);
    res.setHeader('Retry-After', String(retryAfterSec));
    res.status(429).json({
      error: 'Too many STK Push prompts sent to this phone number. Please wait before retrying.',
      retryAfterSec,
    });
    return;
  }

  const accountReferenceDaraja = sanitizeDarajaText(body.accountReference, 'XMARKETS', 12);
  const transactionDescDaraja = sanitizeDarajaText(body.transactionDesc, 'Atherax Pay', 13);
  const accountReferenceStored = sanitizeDisplayText(body.accountReference, 'XMARKETS', 64);
  const transactionDescStored = sanitizeDisplayText(body.transactionDesc, 'Atherax Pay', 100);

  const feeBreakdown = calculateTieredFee(rawAmount);
  if (feeBreakdown.amountCharged > MAX_AMOUNT_KES) {
    res.status(400).json({
      error: `Total charge including fee (KES ${feeBreakdown.amountCharged.toLocaleString('en-KE')}) exceeds the KES ${MAX_AMOUNT_KES.toLocaleString('en-KE')} STK Push limit.`,
      feeBreakdown,
    });
    return;
  }

  const config = loadConfig();
  const credentials = getCredentialStatus(config);
  if (!credentials.allRequiredConfigured) {
    res.status(503).json({
      error:
        'M-Pesa Daraja credentials are not configured on the server. Add the missing keys in your Vercel project Environment Variables.',
      credentialsConfigured: false,
      missing: credentials.missingRequired,
      feeBreakdown,
    });
    return;
  }

  const callbackUrlWithToken = resolveCallbackUrl(req, config, true);
  const callbackUrlPublic = resolveCallbackUrl(req, config, false);
  if (!callbackUrlWithToken) {
    res.status(500).json({
      error: 'Unable to determine a valid MPESA_CALLBACK_URL. Configure MPESA_CALLBACK_URL or APP_URL.',
    });
    return;
  }

  let upstream: Awaited<ReturnType<typeof initiateDarajaStkPush>>;
  try {
    upstream = await initiateDarajaStkPush(config, {
      phone: normalizedPhone,
      amountCharged: feeBreakdown.amountCharged,
      accountReference: accountReferenceDaraja,
      transactionDesc: transactionDescDaraja,
      callbackUrl: callbackUrlWithToken,
    });
  } catch (err) {
    if (err instanceof DarajaError) {
      res.status(err.httpStatus).json({
        success: false,
        error: err.message,
        upstream: err.upstream,
        feeBreakdown,
      });
      return;
    }

    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    res.status(isTimeout ? 504 : 502).json({
      success: false,
      error: isTimeout
        ? 'Timed out while contacting Safaricom Daraja.'
        : 'Failed to communicate with Safaricom Daraja.',
    });
    return;
  }

  const accepted = upstream.responseCode === '0';
  const ledgerInput = {
    checkoutRequestId: upstream.checkoutRequestId,
    merchantRequestId: upstream.merchantRequestId,
    phone: normalizedPhone,
    baseAmount: feeBreakdown.baseAmount,
    feeRate: feeBreakdown.feeRate,
    feePercent: feeBreakdown.feePercent,
    fee: feeBreakdown.fee,
    exactTotal: feeBreakdown.exactTotal,
    amountCharged: feeBreakdown.amountCharged,
    accountReference: accountReferenceStored,
    transactionDesc: transactionDescStored,
    shortCode: config.shortCode,
    partyB: config.partyB,
    transactionType: config.transactionType,
    env: config.env,
    status: accepted ? ('pending' as const) : ('failed' as const),
    customerMessage: upstream.customerMessage,
    darajaResponseCode: upstream.responseCode,
    resultDesc: accepted ? 'Awaiting customer M-Pesa PIN confirmation.' : upstream.responseDescription,
    darajaTimestamp: upstream.timestamp,
    callbackUrl: callbackUrlPublic,
  };

  let stored: StoredTransaction | null = null;
  for (let attempt = 1; attempt <= 2 && !stored; attempt += 1) {
    try {
      stored = await createTransaction(ledgerInput);
    } catch (err) {
      console.error('[stk-push] ledger write failed', {
        attempt,
        checkoutRequestId: upstream.checkoutRequestId,
        merchantRequestId: upstream.merchantRequestId,
        error: err instanceof Error ? err.message : 'Unknown error',
      });
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  if (!stored) {
    // The customer may already have the prompt. Surface the identifiers so it can be reconciled.
    res.status(500).json({
      success: false,
      error:
        'The STK Push was sent to the customer but the transaction could not be recorded. Do not retry; reconcile using the CheckoutRequestID.',
      checkoutRequestId: upstream.checkoutRequestId,
      merchantRequestId: upstream.merchantRequestId,
    });
    return;
  }

  res.status(accepted ? 200 : 400).json({
    success: accepted,
    checkoutRequestId: stored.checkoutRequestId,
    merchantRequestId: stored.merchantRequestId,
    responseCode: upstream.responseCode,
    responseDescription: upstream.responseDescription,
    customerMessage: upstream.customerMessage,
    status: stored.status,
    phone: stored.phone,
    baseAmount: stored.baseAmount,
    fee: stored.fee,
    feeRate: stored.feeRate,
    feePercent: stored.feePercent,
    feeLabel: FEE_RECIPIENT_LABEL,
    exactTotal: stored.exactTotal,
    amountCharged: stored.amountCharged,
    accountReference: stored.accountReference,
    transactionDesc: stored.transactionDesc,
    shortCode: Number(config.shortCode),
    partyB: Number(config.partyB),
    transactionType: config.transactionType,
    env: config.env,
    callbackUrl: callbackUrlPublic,
    timestamp: upstream.timestamp,
  });
});

/**
 * POST /api/payments/callback - Safaricom STK Push result webhook.
 * All persistence is awaited BEFORE responding: a serverless function may be frozen the moment the
 * response is sent, so nothing may be left running in the background.
 */
export const callbackRoute = withApi({ methods: ['POST'], cors: 'public' }, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  if (!hasValidCallbackToken(req)) {
    await insertWebhookLog({
      checkoutRequestId: null,
      merchantRequestId: null,
      resultCode: null,
      resultDesc: 'Rejected callback with missing or invalid token.',
      matchStatus: 'invalid',
      note: 'Callback token verification failed.',
      rawPayload: JSON.stringify({ redacted: true }),
    });
    res.status(401).json({ error: 'Unauthorized callback request.' });
    return;
  }

  const rawPayload = JSON.stringify(req.body ?? null);
  console.info('[mpesa:callback] received', {
    length: rawPayload.length,
    timestamp: new Date().toISOString(),
  });

  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    await insertWebhookLog({
      checkoutRequestId: null,
      merchantRequestId: null,
      resultCode: null,
      resultDesc: 'Payload was not a JSON object.',
      matchStatus: 'invalid',
      note: 'Ignored malformed callback payload.',
      rawPayload,
    });
    res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
    return;
  }

  const root = req.body as Record<string, unknown>;
  const bodyObj = root.Body && typeof root.Body === 'object' ? (root.Body as Record<string, unknown>) : null;
  const stkCallback =
    bodyObj?.stkCallback && typeof bodyObj.stkCallback === 'object'
      ? (bodyObj.stkCallback as Record<string, unknown>)
      : null;

  const checkoutRequestId =
    typeof stkCallback?.CheckoutRequestID === 'string' ? stkCallback.CheckoutRequestID.trim() : '';
  const merchantRequestId =
    typeof stkCallback?.MerchantRequestID === 'string' ? stkCallback.MerchantRequestID.trim() : null;
  const resultCode = Number(stkCallback?.ResultCode);
  const resultDesc = sanitizeDisplayText(stkCallback?.ResultDesc, 'No result description provided.', 300);

  if (!checkoutRequestId || !CHECKOUT_ID_RE.test(checkoutRequestId) || !Number.isInteger(resultCode)) {
    await insertWebhookLog({
      checkoutRequestId: checkoutRequestId || null,
      merchantRequestId,
      resultCode: Number.isInteger(resultCode) ? resultCode : null,
      resultDesc,
      matchStatus: 'invalid',
      note: 'Missing or invalid Body.stkCallback.CheckoutRequestID or ResultCode.',
      rawPayload,
    });
    res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
    return;
  }

  const callbackMeta =
    stkCallback?.CallbackMetadata && typeof stkCallback.CallbackMetadata === 'object'
      ? (stkCallback.CallbackMetadata as Record<string, unknown>)
      : null;
  const extracted = extractCallbackMetadata(callbackMeta?.Item);

  let outcome: Awaited<ReturnType<typeof processStkCallbackAtomic>>;
  try {
    outcome = await processStkCallbackAtomic({
      checkoutRequestId,
      merchantRequestId,
      resultCode,
      resultDesc,
      paidAmount: extracted.paidAmount,
      mpesaReceiptNumber: extracted.mpesaReceiptNumber,
      mpesaTransactionDate: extracted.mpesaTransactionDate,
      rawPayload,
    });
  } catch (err) {
    // Log reconciliation identifiers (no phone number) so a lost callback can be repaired by hand.
    console.error('[mpesa:callback] persistence failed', {
      checkoutRequestId,
      merchantRequestId,
      resultCode,
      resultDesc,
      paidAmount: extracted.paidAmount,
      mpesaReceiptNumber: extracted.mpesaReceiptNumber,
      error: err instanceof Error ? err.message : 'Unknown error',
    });
    res.status(500).json({ error: 'Callback could not be recorded.' });
    return;
  }

  console.info('[mpesa:callback] processed', {
    checkoutRequestId,
    matchStatus: outcome.matchStatus,
    updatedStatus: outcome.updatedStatus ?? null,
    feeLabel: FEE_RECIPIENT_LABEL,
  });

  res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

/** GET /api/payments/status/:checkoutRequestId */
export const paymentStatusRoute = withApi({ methods: ['GET'], cors: 'public' }, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const ipCheck = statusIpLimiter.check(req.ip);
  if (!ipCheck.allowed) {
    res.setHeader('Retry-After', String(ipCheck.retryAfterSec));
    res.status(429).json({ error: 'Too many status requests. Please slow down.' });
    return;
  }

  // Vercel/Express provide the dynamic segment as a param; fall back to the URL path if absent.
  let rawId = req.query.checkoutRequestId;
  if (typeof rawId !== 'string') {
    try {
      rawId = decodeURIComponent(req.path.split('/').filter(Boolean).pop() ?? '');
    } catch {
      rawId = '';
    }
  }
  const checkoutRequestId = rawId.trim();

  if (!CHECKOUT_ID_RE.test(checkoutRequestId)) {
    res.status(400).json({ error: 'Invalid checkoutRequestId format.' });
    return;
  }

  const tx = await getTransactionByCheckoutId(checkoutRequestId);
  if (!tx) {
    res.status(404).json({ error: 'Transaction not found.' });
    return;
  }

  if (await isAdminAuthenticated(req)) {
    res.status(200).json(tx);
    return;
  }

  res.status(200).json(toPublicTransaction(tx));
});
