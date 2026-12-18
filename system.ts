import { getAdminAuthMode, isAdminAuthenticated, type AdminAuthModeInfo } from '../auth.js';
import { getGatewayMetadata, loadConfig } from '../config.js';
import { EMPTY_AGGREGATES, getAggregates, type TransactionAggregates } from '../db.js';
import { withApi } from '../http.js';
import { getStorageInfo } from '../sql.js';

/** GET /health - pure liveness probe. Deliberately never touches the database. */
export const healthRoute = withApi({ methods: ['GET'], cors: 'public' }, (_req, res) => {
  const config = loadConfig();
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    status: 'ok',
    env: config.env,
  });
});

/** GET /api/status - public gateway metadata (no customer PII, no receipts, no secret values). */
export const statusRoute = withApi({ methods: ['GET'], cors: 'public' }, async (req, res) => {
  const config = loadConfig();
  const metadata = getGatewayMetadata(req, config);
  const storage = getStorageInfo();

  let aggregates: TransactionAggregates = EMPTY_AGGREGATES;
  let adminAuth: AdminAuthModeInfo = config.adminPasscode
    ? { configured: true, source: 'env' }
    : { configured: false, source: 'unclaimed' };
  let authenticated = false;
  let healthy = true;

  try {
    [aggregates, adminAuth, authenticated] = await Promise.all([
      getAggregates(),
      getAdminAuthMode(),
      isAdminAuthenticated(req),
    ]);
  } catch (err) {
    // Keep the status page (and Vercel health checks) alive even if the database is unreachable.
    healthy = false;
    console.error('[status] storage unavailable:', err instanceof Error ? err.message : 'Unknown error');
  }

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    ...metadata,
    ...aggregates,
    adminAuth,
    authenticated,
    serverTime: new Date().toISOString(),
    storage: { ...storage, healthy },
  });
});
