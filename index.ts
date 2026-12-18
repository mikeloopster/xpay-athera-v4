import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  adminAuthStateRoute,
  adminLoginRoute,
  adminLogoutRoute,
  adminOverviewRoute,
  adminSetupRoute,
  adminWebhooksRoute,
} from './admin.js';
import { callbackRoute, paymentStatusRoute, stkPushRoute } from './payments.js';
import { healthRoute, statusRoute } from './system.js';

export type NodeRoute = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/**
 * Route table used by the local/self-hosted Express server (server.ts).
 * On Vercel the same handlers are exported by the thin files under /api.
 */
export const apiRoutes: ReadonlyArray<{ path: string; handler: NodeRoute }> = [
  { path: '/health', handler: healthRoute },
  { path: '/api/status', handler: statusRoute },
  { path: '/api/payments/stk-push', handler: stkPushRoute },
  { path: '/api/payments/callback', handler: callbackRoute },
  { path: '/api/payments/status/:checkoutRequestId', handler: paymentStatusRoute },
  { path: '/api/admin/auth-state', handler: adminAuthStateRoute },
  { path: '/api/admin/setup', handler: adminSetupRoute },
  { path: '/api/admin/login', handler: adminLoginRoute },
  { path: '/api/admin/logout', handler: adminLogoutRoute },
  { path: '/api/admin/overview', handler: adminOverviewRoute },
  { path: '/api/admin/webhooks', handler: adminWebhooksRoute },
];
