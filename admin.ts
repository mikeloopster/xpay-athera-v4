import {
  claimInitialAdminPassword,
  getAdminAuthMode,
  isAdminAuthenticated,
  issueAdminSession,
  requireAdmin,
  revokeAdminSession,
  verifyAdminCredential,
} from '../auth.js';
import { getGatewayMetadata, loadConfig } from '../config.js';
import { getAggregates, listRecentTransactions, listWebhookLogs } from '../db.js';
import { withApi } from '../http.js';
import { authIpLimiter } from '../rateLimit.js';
import { FEE_RECIPIENT_LABEL } from '../../shared/fees.js';

function readPassword(body: unknown): string {
  if (body && typeof body === 'object' && typeof (body as { password?: unknown }).password === 'string') {
    return (body as { password: string }).password;
  }
  return '';
}

/** GET /api/admin/auth-state */
export const adminAuthStateRoute = withApi({ methods: ['GET'], cors: 'admin' }, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const [mode, authenticated] = await Promise.all([getAdminAuthMode(), isAdminAuthenticated(req)]);
  res.status(200).json({ ...mode, authenticated });
});

/** POST /api/admin/setup - one-time claim of the admin password (when ADMIN_PASSCODE is not set). */
export const adminSetupRoute = withApi({ methods: ['POST'], cors: 'admin' }, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const ipCheck = authIpLimiter.check(`setup:${req.ip}`);
  if (!ipCheck.allowed) {
    res.status(429).json({ error: 'Too many attempts. Please wait a minute.' });
    return;
  }

  const result = await claimInitialAdminPassword(readPassword(req.body));
  if (!result.ok) {
    res.status(result.status).json({ error: result.reason });
    return;
  }

  const session = await issueAdminSession();
  res.status(201).json({
    token: session.token,
    expiresAt: session.expiresAt,
    authMode: await getAdminAuthMode(),
  });
});

/** POST /api/admin/login */
export const adminLoginRoute = withApi({ methods: ['POST'], cors: 'admin' }, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const ipCheck = authIpLimiter.check(`login:${req.ip}`);
  if (!ipCheck.allowed) {
    res.status(429).json({ error: 'Too many sign-in attempts. Please wait a minute.' });
    return;
  }

  const authMode = await getAdminAuthMode();
  if (!authMode.configured) {
    res.status(409).json({ error: 'No admin password is set yet. Create one first.' });
    return;
  }

  if (!(await verifyAdminCredential(readPassword(req.body)))) {
    res.status(401).json({ error: 'Invalid admin password.' });
    return;
  }

  const session = await issueAdminSession();
  res.status(200).json({
    token: session.token,
    expiresAt: session.expiresAt,
    authMode,
  });
});

/** POST /api/admin/logout */
export const adminLogoutRoute = withApi({ methods: ['POST'], cors: 'admin' }, async (req, res) => {
  await revokeAdminSession(req);
  res.status(204).end();
});

/** GET /api/admin/overview */
export const adminOverviewRoute = withApi({ methods: ['GET'], cors: 'admin' }, async (req, res) => {
  if (!(await requireAdmin(req, res))) {
    return;
  }

  const config = loadConfig();
  const metadata = getGatewayMetadata(req, config);
  const [aggregates, recentTransactions] = await Promise.all([getAggregates(), listRecentTransactions(100)]);

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    ...metadata,
    ...aggregates,
    feeRecipientLabel: FEE_RECIPIENT_LABEL,
    recentTransactions,
    serverTime: new Date().toISOString(),
  });
});

/** GET /api/admin/webhooks */
export const adminWebhooksRoute = withApi({ methods: ['GET'], cors: 'admin' }, async (req, res) => {
  if (!(await requireAdmin(req, res))) {
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    logs: await listWebhookLogs(100),
  });
});
