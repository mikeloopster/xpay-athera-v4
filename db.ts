import {
  FEE_RECIPIENT_LABEL,
  maskPhone,
  type MpesaEnvironment,
  type TransactionStatus,
  type WebhookMatchStatus,
} from '../shared/fees.js';
import { createDriver, type SqlDriver, type SqlExecutor, type SqlRow } from './sql.js';

export interface StoredTransaction {
  id: number;
  checkoutRequestId: string;
  merchantRequestId: string;
  phone: string;
  maskedPhone: string;
  baseAmount: number;
  feeRate: number;
  feePercent: string;
  fee: number;
  feeLabel: string;
  exactTotal: number;
  amountCharged: number;
  paidAmount: number | null;
  accountReference: string;
  transactionDesc: string;
  shortCode: string;
  partyB: string;
  transactionType: string;
  env: MpesaEnvironment;
  status: TransactionStatus;
  resultCode: number | null;
  resultDesc: string | null;
  mpesaReceiptNumber: string | null;
  mpesaTransactionDate: string | null;
  customerMessage: string | null;
  darajaResponseCode: string | null;
  darajaTimestamp: string;
  callbackUrl: string;
  callbackProcessed: boolean;
  rawCallback: unknown | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicTransactionRecord {
  checkoutRequestId: string;
  merchantRequestId: string;
  phone: string;
  baseAmount: number;
  feeRate: number;
  feePercent: string;
  fee: number;
  feeLabel: string;
  exactTotal: number;
  amountCharged: number;
  paidAmount: number | null;
  accountReference: string;
  transactionDesc: string;
  status: TransactionStatus;
  resultCode: number | null;
  resultDesc: string | null;
  mpesaReceiptNumber: string | null;
  mpesaTransactionDate: string | null;
  customerMessage: string | null;
  env: MpesaEnvironment;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookLogEntry {
  id: number;
  checkoutRequestId: string | null;
  merchantRequestId: string | null;
  resultCode: number | null;
  resultDesc: string | null;
  matchStatus: WebhookMatchStatus;
  note: string | null;
  rawPayload: string;
  receivedAt: string;
}

export interface TransactionAggregates {
  transactionCount: number;
  completedCount: number;
  pendingCount: number;
  failedCount: number;
  completedFeesTotal: number;
  completedVolumeTotal: number;
  completedChargedTotal: number;
  webhookCount: number;
}

interface TransactionRow {
  id: number;
  checkout_request_id: string;
  merchant_request_id: string;
  phone: string;
  base_amount: number;
  fee_rate: number;
  fee_percent: string;
  fee: number;
  fee_label: string;
  exact_total: number;
  amount_charged: number;
  paid_amount: number | null;
  account_reference: string;
  transaction_desc: string;
  short_code: string;
  party_b: string;
  transaction_type: string;
  env: MpesaEnvironment;
  status: TransactionStatus;
  result_code: number | null;
  result_desc: string | null;
  mpesa_receipt_number: string | null;
  mpesa_transaction_date: string | null;
  customer_message: string | null;
  daraja_response_code: string | null;
  daraja_timestamp: string;
  callback_url: string;
  callback_processed: number;
  raw_callback: string | null;
  created_at: string;
  updated_at: string;
}

interface WebhookRow {
  id: number;
  checkout_request_id: string | null;
  merchant_request_id: string | null;
  result_code: number | null;
  result_desc: string | null;
  match_status: WebhookMatchStatus;
  note: string | null;
  raw_payload: string;
  received_at: string;
}

interface AdminAuthRow {
  id: number;
  password_hash: string;
  created_at: string;
}

const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    checkout_request_id TEXT NOT NULL UNIQUE,
    merchant_request_id TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL,
    base_amount REAL NOT NULL,
    fee_rate REAL NOT NULL,
    fee_percent TEXT NOT NULL,
    fee REAL NOT NULL,
    fee_label TEXT NOT NULL DEFAULT 'Fee sent to XMARKETS',
    exact_total REAL NOT NULL,
    amount_charged INTEGER NOT NULL,
    paid_amount REAL,
    account_reference TEXT NOT NULL,
    transaction_desc TEXT NOT NULL,
    short_code TEXT NOT NULL,
    party_b TEXT NOT NULL,
    transaction_type TEXT NOT NULL,
    env TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
    result_code INTEGER,
    result_desc TEXT,
    mpesa_receipt_number TEXT,
    mpesa_transaction_date TEXT,
    customer_message TEXT,
    daraja_response_code TEXT,
    daraja_timestamp TEXT NOT NULL,
    callback_url TEXT NOT NULL,
    callback_processed INTEGER NOT NULL DEFAULT 0,
    raw_callback TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_transactions_created_at ON transactions(created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status)',
  'CREATE INDEX IF NOT EXISTS idx_transactions_phone_created ON transactions(phone, created_at)',
  `CREATE TABLE IF NOT EXISTS webhook_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    checkout_request_id TEXT,
    merchant_request_id TEXT,
    result_code INTEGER,
    result_desc TEXT,
    match_status TEXT NOT NULL,
    note TEXT,
    raw_payload TEXT NOT NULL,
    received_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_webhook_logs_received_at ON webhook_logs(received_at DESC)',
  `CREATE TABLE IF NOT EXISTS admin_auth (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  // Admin Bearer sessions live in the database (hash only) so every serverless instance can validate them.
  `CREATE TABLE IF NOT EXISTS admin_sessions (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires_at ON admin_sessions(expires_at)',
];

let driverPromise: Promise<SqlDriver> | null = null;

/** Lazily opens the configured database once per process/instance and ensures the schema exists. */
export function getDb(): Promise<SqlDriver> {
  if (!driverPromise) {
    driverPromise = (async () => {
      const driver = await createDriver();
      await driver.batch(SCHEMA_STATEMENTS);
      return driver;
    })().catch((err: unknown) => {
      // Allow a later request to retry instead of caching a failed initialisation.
      driverPromise = null;
      throw err;
    });
  }
  return driverPromise;
}

function parseJsonSafe(raw: string | null): unknown | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function mapTransactionRow(row: TransactionRow): StoredTransaction {
  return {
    id: row.id,
    checkoutRequestId: row.checkout_request_id,
    merchantRequestId: row.merchant_request_id,
    phone: row.phone,
    maskedPhone: maskPhone(row.phone),
    baseAmount: Number(row.base_amount),
    feeRate: Number(row.fee_rate),
    feePercent: row.fee_percent,
    fee: Number(row.fee),
    feeLabel: row.fee_label || FEE_RECIPIENT_LABEL,
    exactTotal: Number(row.exact_total),
    amountCharged: Number(row.amount_charged),
    paidAmount: row.paid_amount === null ? null : Number(row.paid_amount),
    accountReference: row.account_reference,
    transactionDesc: row.transaction_desc,
    shortCode: row.short_code,
    partyB: row.party_b,
    transactionType: row.transaction_type,
    env: row.env,
    status: row.status,
    resultCode: row.result_code,
    resultDesc: row.result_desc,
    mpesaReceiptNumber: row.mpesa_receipt_number,
    mpesaTransactionDate: row.mpesa_transaction_date,
    customerMessage: row.customer_message,
    darajaResponseCode: row.daraja_response_code,
    darajaTimestamp: row.daraja_timestamp,
    callbackUrl: row.callback_url,
    callbackProcessed: Number(row.callback_processed) === 1,
    rawCallback: parseJsonSafe(row.raw_callback),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toPublicTransaction(tx: StoredTransaction): PublicTransactionRecord {
  return {
    checkoutRequestId: tx.checkoutRequestId,
    merchantRequestId: tx.merchantRequestId,
    phone: tx.maskedPhone,
    baseAmount: tx.baseAmount,
    feeRate: tx.feeRate,
    feePercent: tx.feePercent,
    fee: tx.fee,
    feeLabel: tx.feeLabel,
    exactTotal: tx.exactTotal,
    amountCharged: tx.amountCharged,
    paidAmount: tx.paidAmount,
    accountReference: tx.accountReference,
    transactionDesc: tx.transactionDesc,
    status: tx.status,
    resultCode: tx.resultCode,
    resultDesc: tx.resultDesc,
    mpesaReceiptNumber: tx.mpesaReceiptNumber,
    mpesaTransactionDate: tx.mpesaTransactionDate,
    customerMessage: tx.customerMessage,
    env: tx.env,
    createdAt: tx.createdAt,
    updatedAt: tx.updatedAt,
  };
}

export interface CreateTransactionInput {
  checkoutRequestId: string;
  merchantRequestId: string;
  phone: string;
  baseAmount: number;
  feeRate: number;
  feePercent: string;
  fee: number;
  exactTotal: number;
  amountCharged: number;
  accountReference: string;
  transactionDesc: string;
  shortCode: string;
  partyB: string;
  transactionType: string;
  env: MpesaEnvironment;
  status: TransactionStatus;
  customerMessage: string | null;
  darajaResponseCode: string | null;
  resultDesc: string | null;
  darajaTimestamp: string;
  callbackUrl: string;
}

export async function createTransaction(input: CreateTransactionInput): Promise<StoredTransaction> {
  const db = await getDb();
  const now = new Date().toISOString();

  const result = await db.execute(
    `
    INSERT INTO transactions (
      checkout_request_id, merchant_request_id, phone, base_amount, fee_rate, fee_percent,
      fee, fee_label, exact_total, amount_charged, account_reference, transaction_desc,
      short_code, party_b, transaction_type, env, status, customer_message,
      daraja_response_code, result_desc, daraja_timestamp, callback_url,
      callback_processed, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING *
  `,
    [
      input.checkoutRequestId,
      input.merchantRequestId,
      input.phone,
      input.baseAmount,
      input.feeRate,
      input.feePercent,
      input.fee,
      FEE_RECIPIENT_LABEL,
      input.exactTotal,
      input.amountCharged,
      input.accountReference,
      input.transactionDesc,
      input.shortCode,
      input.partyB,
      input.transactionType,
      input.env,
      input.status,
      input.customerMessage,
      input.darajaResponseCode,
      input.resultDesc,
      input.darajaTimestamp,
      input.callbackUrl,
      input.status === 'pending' ? 0 : 1,
      now,
      now,
    ],
  );

  const row = result.rows[0] as unknown as TransactionRow | undefined;
  if (!row) {
    throw new Error('Failed to retrieve newly created transaction.');
  }
  return mapTransactionRow(row);
}

export async function getTransactionByCheckoutId(checkoutRequestId: string): Promise<StoredTransaction | null> {
  const db = await getDb();
  const result = await db.execute('SELECT * FROM transactions WHERE checkout_request_id = ? LIMIT 1', [
    checkoutRequestId,
  ]);
  const row = result.rows[0] as unknown as TransactionRow | undefined;
  return row ? mapTransactionRow(row) : null;
}

export async function listRecentTransactions(limit = 100): Promise<StoredTransaction[]> {
  const db = await getDb();
  const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 250);
  const result = await db.execute('SELECT * FROM transactions ORDER BY id DESC LIMIT ?', [safeLimit]);
  return (result.rows as unknown as TransactionRow[]).map(mapTransactionRow);
}

/** Durable per-phone counter used to rate-limit STK prompts across serverless instances. */
export async function countTransactionsForPhoneSince(phone: string, sinceIso: string): Promise<number> {
  const db = await getDb();
  const result = await db.execute(
    'SELECT COUNT(*) AS recent_count FROM transactions WHERE phone = ? AND created_at > ?',
    [phone, sinceIso],
  );
  return Number(result.rows[0]?.recent_count ?? 0);
}

export const EMPTY_AGGREGATES: TransactionAggregates = {
  transactionCount: 0,
  completedCount: 0,
  pendingCount: 0,
  failedCount: 0,
  completedFeesTotal: 0,
  completedVolumeTotal: 0,
  completedChargedTotal: 0,
  webhookCount: 0,
};

export async function getAggregates(): Promise<TransactionAggregates> {
  const db = await getDb();
  const result = await db.execute(`
    SELECT
      COUNT(*) AS transaction_count,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
      COALESCE(SUM(CASE WHEN status = 'completed' THEN fee ELSE 0 END), 0) AS completed_fees_total,
      COALESCE(SUM(CASE WHEN status = 'completed' THEN base_amount ELSE 0 END), 0) AS completed_volume_total,
      COALESCE(SUM(CASE WHEN status = 'completed' THEN COALESCE(paid_amount, amount_charged) ELSE 0 END), 0) AS completed_charged_total,
      (SELECT COUNT(*) FROM webhook_logs) AS webhook_count
    FROM transactions
  `);
  const row = (result.rows[0] ?? {}) as Record<string, number | null>;

  return {
    transactionCount: Number(row.transaction_count ?? 0),
    completedCount: Number(row.completed_count ?? 0),
    pendingCount: Number(row.pending_count ?? 0),
    failedCount: Number(row.failed_count ?? 0),
    completedFeesTotal: Math.round(Number(row.completed_fees_total ?? 0) * 100) / 100,
    completedVolumeTotal: Math.round(Number(row.completed_volume_total ?? 0) * 100) / 100,
    completedChargedTotal: Math.round(Number(row.completed_charged_total ?? 0) * 100) / 100,
    webhookCount: Number(row.webhook_count ?? 0),
  };
}

const WEBHOOK_INSERT_SQL = `
  INSERT INTO webhook_logs (
    checkout_request_id, merchant_request_id, result_code, result_desc,
    match_status, note, raw_payload, received_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`;

function truncatePayload(raw: string): string {
  return raw.length > 32000 ? `${raw.slice(0, 32000)}…[truncated]` : raw;
}

export async function insertWebhookLog(entry: {
  checkoutRequestId: string | null;
  merchantRequestId: string | null;
  resultCode: number | null;
  resultDesc: string | null;
  matchStatus: WebhookMatchStatus;
  note: string | null;
  rawPayload: string;
}): Promise<void> {
  const db = await getDb();
  await db.execute(WEBHOOK_INSERT_SQL, [
    entry.checkoutRequestId,
    entry.merchantRequestId,
    entry.resultCode,
    entry.resultDesc,
    entry.matchStatus,
    entry.note,
    truncatePayload(entry.rawPayload),
    new Date().toISOString(),
  ]);
}

export async function listWebhookLogs(limit = 100): Promise<WebhookLogEntry[]> {
  const db = await getDb();
  const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 200);
  const result = await db.execute('SELECT * FROM webhook_logs ORDER BY id DESC LIMIT ?', [safeLimit]);

  return (result.rows as unknown as WebhookRow[]).map((row) => ({
    id: row.id,
    checkoutRequestId: row.checkout_request_id,
    merchantRequestId: row.merchant_request_id,
    resultCode: row.result_code,
    resultDesc: row.result_desc,
    matchStatus: row.match_status,
    note: row.note,
    rawPayload: row.raw_payload,
    receivedAt: row.received_at,
  }));
}

export interface CallbackProcessInput {
  checkoutRequestId: string;
  merchantRequestId: string | null;
  resultCode: number;
  resultDesc: string;
  paidAmount: number | null;
  mpesaReceiptNumber: string | null;
  mpesaTransactionDate: string | null;
  rawPayload: string;
}

export interface CallbackProcessResult {
  matchStatus: WebhookMatchStatus;
  note: string;
  updatedStatus?: TransactionStatus;
}

async function logWebhookInTx(
  tx: SqlExecutor,
  input: CallbackProcessInput,
  matchStatus: WebhookMatchStatus,
  resultDesc: string,
  note: string,
  payload: string,
  now: string,
): Promise<void> {
  await tx.execute(WEBHOOK_INSERT_SQL, [
    input.checkoutRequestId,
    input.merchantRequestId,
    input.resultCode,
    resultDesc,
    matchStatus,
    note,
    payload,
    now,
  ]);
}

export async function processStkCallbackAtomic(input: CallbackProcessInput): Promise<CallbackProcessResult> {
  const db = await getDb();
  const now = new Date().toISOString();
  const payload = truncatePayload(input.rawPayload);

  return db.transaction(async (tx): Promise<CallbackProcessResult> => {
    const lookup = await tx.execute('SELECT * FROM transactions WHERE checkout_request_id = ? LIMIT 1', [
      input.checkoutRequestId,
    ]);
    const existing = lookup.rows[0] as unknown as TransactionRow | undefined;

    if (!existing) {
      await logWebhookInTx(
        tx,
        input,
        'unmatched',
        input.resultDesc,
        'No matching STK Push transaction found; ledger unchanged.',
        payload,
        now,
      );
      return { matchStatus: 'unmatched', note: 'No matching STK Push transaction found.' };
    }

    if (
      input.merchantRequestId &&
      existing.merchant_request_id &&
      input.merchantRequestId !== existing.merchant_request_id
    ) {
      await logWebhookInTx(
        tx,
        input,
        'mismatch',
        input.resultDesc,
        'MerchantRequestID did not match tracked transaction; ledger unchanged.',
        payload,
        now,
      );
      return { matchStatus: 'mismatch', note: 'MerchantRequestID mismatch.' };
    }

    if (Number(existing.callback_processed) === 1 || existing.status !== 'pending') {
      await logWebhookInTx(
        tx,
        input,
        'duplicate',
        input.resultDesc,
        `Duplicate callback ignored; transaction already finalized as ${existing.status}.`,
        payload,
        now,
      );
      return { matchStatus: 'duplicate', note: 'Duplicate callback ignored.', updatedStatus: existing.status };
    }

    const amountSufficient =
      input.resultCode !== 0 || input.paidAmount === null || input.paidAmount >= Number(existing.amount_charged);

    const nextStatus: TransactionStatus = input.resultCode === 0 && amountSufficient ? 'completed' : 'failed';

    const finalDesc =
      input.resultCode === 0 && !amountSufficient
        ? `Paid amount (${input.paidAmount}) was below expected charge (${existing.amount_charged}).`
        : input.resultDesc;

    const updateResult = await tx.execute(
      `
      UPDATE transactions
      SET
        status = ?,
        result_code = ?,
        result_desc = ?,
        paid_amount = ?,
        mpesa_receipt_number = ?,
        mpesa_transaction_date = ?,
        callback_processed = 1,
        raw_callback = ?,
        updated_at = ?
      WHERE checkout_request_id = ? AND callback_processed = 0
    `,
      [
        nextStatus,
        input.resultCode,
        finalDesc,
        input.paidAmount,
        input.mpesaReceiptNumber,
        input.mpesaTransactionDate,
        payload,
        now,
        input.checkoutRequestId,
      ],
    );

    const changed = updateResult.changes > 0;
    const matchStatus: WebhookMatchStatus = changed ? 'matched' : 'duplicate';
    const note = changed
      ? `Updated transaction to ${nextStatus} (${FEE_RECIPIENT_LABEL}).`
      : 'Concurrent duplicate callback ignored.';

    await logWebhookInTx(tx, input, matchStatus, finalDesc, note, payload, now);

    return { matchStatus, note, updatedStatus: nextStatus };
  });
}

export async function getStoredAdminHash(): Promise<string | null> {
  const db = await getDb();
  const result = await db.execute('SELECT id, password_hash, created_at FROM admin_auth WHERE id = 1 LIMIT 1');
  const row = result.rows[0] as unknown as AdminAuthRow | undefined;
  return row ? row.password_hash : null;
}

export async function claimAdminPasswordHash(passwordHash: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute(
    `
    INSERT OR IGNORE INTO admin_auth (id, password_hash, created_at)
    VALUES (1, ?, ?)
  `,
    [passwordHash, new Date().toISOString()],
  );
  return result.changes === 1;
}

/* ---- Admin sessions (stored as SHA-256 token hashes) ------------------------------------ */

export async function createAdminSessionRecord(
  tokenHash: string,
  createdAtMs: number,
  expiresAtMs: number,
  maxActive: number,
): Promise<void> {
  const db = await getDb();
  await db.execute('INSERT INTO admin_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)', [
    tokenHash,
    createdAtMs,
    expiresAtMs,
  ]);
  // Housekeeping: drop expired sessions and cap the total number of live sessions.
  await db.execute('DELETE FROM admin_sessions WHERE expires_at <= ?', [createdAtMs]);
  await db.execute(
    `DELETE FROM admin_sessions WHERE token_hash IN (
       SELECT token_hash FROM admin_sessions ORDER BY created_at DESC LIMIT -1 OFFSET ?
     )`,
    [maxActive],
  );
}

export async function getAdminSessionExpiry(tokenHash: string): Promise<number | null> {
  const db = await getDb();
  const result = await db.execute('SELECT expires_at FROM admin_sessions WHERE token_hash = ? LIMIT 1', [tokenHash]);
  const row = result.rows[0] as SqlRow | undefined;
  return row ? Number(row.expires_at) : null;
}

export async function deleteAdminSessionRecord(tokenHash: string): Promise<void> {
  const db = await getDb();
  await db.execute('DELETE FROM admin_sessions WHERE token_hash = ?', [tokenHash]);
}
