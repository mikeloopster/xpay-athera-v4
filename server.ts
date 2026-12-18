import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { loadConfig } from './server/config.js';
import { getDb } from './server/db.js';
import { apiRoutes } from './server/routes/index.js';
import { getStorageInfo } from './server/sql.js';

/**
 * Local development / self-hosted entrypoint.
 *
 * All API behaviour lives in server/routes/* and is shared verbatim with the Vercel functions in
 * /api. This file only mounts those handlers on Express and serves the frontend.
 * (Body parsing, CORS and security headers are handled inside each route by server/http.ts, so
 * express.json() is intentionally NOT used here.)
 */
async function startServer() {
  // Fail fast on a broken database configuration and make sure the schema exists.
  await getDb();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  for (const route of apiRoutes) {
    app.all(route.path, route.handler);
  }

  // Clean JSON 404 for unknown API paths.
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Frontend serving: Vite middleware in development, built dist/ in production.
  const distDir = path.resolve(process.cwd(), 'dist');
  const distIndex = path.join(distDir, 'index.html');
  const isDevLifecycle =
    process.env.NODE_ENV === 'development' || process.env.npm_lifecycle_event === 'dev';
  const serveStaticProd = fs.existsSync(distIndex) && !isDevLifecycle;

  if (serveStaticProd) {
    app.use(express.static(distDir, { index: false }));
    app.get(/^\/(?!api\/|health$).*/, (_req: Request, res: Response) => {
      res.sendFile(distIndex);
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  // Final error boundary (no internal stack traces returned to clients).
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[server] unhandled error:', err instanceof Error ? err.message : 'Unknown error');
    res.status(500).json({ error: 'Internal server error.' });
  });

  const config = loadConfig();
  const storage = getStorageInfo();
  app.listen(config.port, '0.0.0.0', () => {
    console.info(
      `[xmarkets-pay] listening on http://0.0.0.0:${config.port} (env=${config.env}, shortcode=${config.shortCode}, till=${config.partyB}, storage=${storage.mode})`,
    );
  });
}

startServer().catch((err) => {
  console.error('[xmarkets-pay] failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});
