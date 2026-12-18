import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { loadConfig, resolveRequestOrigin, type GatewayConfig } from './config.js';

/**
 * Tiny adapter layer so every route is written ONCE and runs unchanged under:
 *   - Vercel Node functions (api/*.ts): plain (req, res), with or without Vercel's helper methods
 *   - Express (server.ts, local dev / self-hosting)
 *
 * It re-implements what server.ts used to do with Express middleware:
 * security headers, route-scoped CORS, JSON body parsing (100 kB cap) and the error boundary.
 */

const MAX_BODY_BYTES = 100 * 1024;

const MOBILE_WEBVIEW_ORIGINS = new Set([
  'capacitor://localhost',
  'ionic://localhost',
  'https://localhost',
  'http://localhost',
]);

export interface ApiRequest {
  method: string;
  headers: IncomingHttpHeaders;
  /** Query-string values plus path params (e.g. checkoutRequestId), first value only. */
  query: Record<string, string | undefined>;
  /** Parsed JSON body (any JSON value) or undefined when empty. */
  body: unknown;
  ip: string;
  /** URL pathname without the query string (fallback for dynamic path params). */
  path: string;
}

export interface ApiResponse {
  setHeader(name: string, value: string | number | readonly string[]): unknown;
  status(code: number): ApiResponse;
  json(body: unknown): unknown;
  end(): unknown;
}

export type RouteHandler = (req: ApiRequest, res: ApiResponse) => Promise<void> | void;

export interface RouteOptions {
  methods: ReadonlyArray<'GET' | 'POST'>;
  /**
   * public  - open CORS unless CORS_ALLOWED_ORIGINS is set
   * admin   - same-origin / allow-listed origins only
   * payment - same-origin / allow-listed only when PAYMENT_API_KEY is configured
   */
  cors: 'public' | 'admin' | 'payment';
}

type RawRequest = IncomingMessage & {
  query?: unknown;
  params?: unknown;
  body?: unknown;
  ip?: string;
};

/* ---------------------------- helpers ---------------------------- */

function firstString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }
  return undefined;
}

function normalizeQuery(raw: RawRequest): Record<string, string | undefined> {
  const out = Object.create(null) as Record<string, string | undefined>;

  let source: Record<string, unknown> = {};
  if (raw.query && typeof raw.query === 'object') {
    source = raw.query as Record<string, unknown>;
  } else {
    try {
      const url = new URL(raw.url ?? '/', 'http://localhost');
      source = Object.fromEntries(url.searchParams.entries());
    } catch {
      source = {};
    }
  }
  for (const [key, value] of Object.entries(source)) {
    out[key] = firstString(value);
  }

  // Express route params (:checkoutRequestId). Vercel puts dynamic [segments] into req.query already.
  if (raw.params && typeof raw.params === 'object') {
    for (const [key, value] of Object.entries(raw.params as Record<string, unknown>)) {
      out[key] = firstString(value);
    }
  }
  return out;
}

function pathnameOf(raw: RawRequest): string {
  try {
    return new URL(raw.url ?? '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

function resolveClientIp(raw: RawRequest): string {
  // Express (trust proxy = 1) already resolved req.ip.
  if (typeof raw.ip === 'string' && raw.ip) {
    return raw.ip;
  }
  // Vercel overwrites these headers at the edge, so they cannot be spoofed by the caller.
  const realIp = firstString(raw.headers['x-real-ip']);
  if (realIp?.trim()) {
    return realIp.trim();
  }
  const forwarded = firstString(raw.headers['x-forwarded-for']);
  if (forwarded?.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return raw.socket?.remoteAddress || 'unknown';
}

type BodyResult = { ok: true; value: unknown } | { ok: false; status: number; error: string };

function parseJsonText(text: string): BodyResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body.' };
  }
}

async function readJsonBody(raw: RawRequest): Promise<BodyResult> {
  // Vercel pre-parses lazily and its getter THROWS on malformed JSON.
  let pre: unknown;
  try {
    pre = raw.body;
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body.' };
  }

  if (pre !== undefined && pre !== null) {
    if (Buffer.isBuffer(pre)) {
      return parseJsonText(pre.toString('utf8'));
    }
    if (typeof pre === 'string') {
      return parseJsonText(pre);
    }
    return { ok: true, value: pre };
  }

  // Stream already consumed by the platform (or no body at all).
  if (raw.readableEnded) {
    return { ok: true, value: undefined };
  }

  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of raw) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        return { ok: false, status: 413, error: 'Request body too large.' };
      }
      chunks.push(buf);
    }
  } catch {
    return { ok: false, status: 400, error: 'Unable to read request body.' };
  }
  return parseJsonText(Buffer.concat(chunks).toString('utf8'));
}

function ensureResponseHelpers(res: ServerResponse): ApiResponse {
  const target = res as ServerResponse & {
    status?: (code: number) => unknown;
    json?: (body: unknown) => unknown;
  };
  if (typeof target.status !== 'function') {
    target.status = (code: number) => {
      res.statusCode = code;
      return res;
    };
  }
  if (typeof target.json !== 'function') {
    target.json = (body: unknown) => {
      if (!res.getHeader('Content-Type')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      res.end(JSON.stringify(body));
      return res;
    };
  }
  return target as unknown as ApiResponse;
}

function applySecurityHeaders(res: ApiResponse): void {
  // X-Frame-Options intentionally omitted so embedded iframe previews keep rendering.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

function isAllowedOrigin(
  origin: string,
  headers: IncomingHttpHeaders,
  config: GatewayConfig,
  isAuthenticatedRoute: boolean,
): boolean {
  const sameOrigin = resolveRequestOrigin({ headers }, config);
  if (sameOrigin && origin === sameOrigin) {
    return true;
  }
  if (config.corsAllowedOrigins.includes(origin)) {
    return true;
  }
  if (MOBILE_WEBVIEW_ORIGINS.has(origin)) {
    return true;
  }
  if (!isAuthenticatedRoute && config.corsAllowedOrigins.length === 0) {
    return true;
  }
  return false;
}

const ALLOWED_METHODS = 'GET, POST, OPTIONS';
const ALLOWED_HEADERS = 'Content-Type, Authorization, X-API-Key, X-Admin-Key, Accept';

/** Returns true when the request was fully answered here (CORS preflight / rejected origin). */
function applyCors(
  method: string,
  headers: IncomingHttpHeaders,
  res: ApiResponse,
  config: GatewayConfig,
  isAuthenticatedRoute: boolean,
): boolean {
  const origin = typeof headers.origin === 'string' ? headers.origin : '';

  if (origin) {
    if (isAllowedOrigin(origin, headers, config, isAuthenticatedRoute)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', ALLOWED_METHODS);
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
      res.setHeader('Access-Control-Max-Age', '600');
    } else if (method === 'OPTIONS') {
      res.status(403).json({ error: 'Origin not allowed by CORS policy.' });
      return true;
    }
  } else if (method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', ALLOWED_METHODS);
    res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
  }

  if (method === 'OPTIONS') {
    res.status(204).end();
    return true;
  }
  return false;
}

/* ---------------------------- public API ---------------------------- */

/**
 * Wraps a route handler into a Node `(req, res)` function usable as a Vercel default export
 * AND as an Express handler.
 */
export function withApi(options: RouteOptions, handler: RouteHandler) {
  return async function route(rawReq: IncomingMessage, rawRes: ServerResponse): Promise<void> {
    const res = ensureResponseHelpers(rawRes);
    const raw = rawReq as RawRequest;

    try {
      applySecurityHeaders(res);

      const method = (raw.method ?? 'GET').toUpperCase();
      const config = loadConfig();
      const isAuthenticatedRoute =
        options.cors === 'admin' || (options.cors === 'payment' && config.paymentApiKey.length > 0);

      if (applyCors(method, raw.headers, res, config, isAuthenticatedRoute)) {
        return;
      }

      const methodAllowed =
        (options.methods as readonly string[]).includes(method) ||
        (method === 'HEAD' && (options.methods as readonly string[]).includes('GET'));
      if (!methodAllowed) {
        res.setHeader('Allow', [...options.methods, 'OPTIONS'].join(', '));
        res.status(405).json({ error: 'Method not allowed.' });
        return;
      }

      let body: unknown;
      if (method !== 'GET' && method !== 'HEAD') {
        const parsed = await readJsonBody(raw);
        if (!parsed.ok) {
          res.status(parsed.status).json({ error: parsed.error });
          return;
        }
        body = parsed.value;
      }

      await handler(
        {
          method,
          headers: raw.headers,
          query: normalizeQuery(raw),
          body,
          ip: resolveClientIp(raw),
          path: pathnameOf(raw),
        },
        res,
      );
    } catch (err) {
      // Never leak stack traces or internals to clients.
      console.error('[api] unhandled error:', err instanceof Error ? err.message : 'Unknown error');
      if (!rawRes.headersSent) {
        res.status(500).json({ error: 'Internal server error.' });
      } else {
        rawRes.end();
      }
    }
  };
}

export function sanitizeDarajaText(value: unknown, fallback: string, maxLen: number): string {
  if (typeof value !== 'string') {
    return fallback;
  }
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[^A-Za-z0-9 ._\-/]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) {
    return fallback;
  }
  return cleaned.slice(0, maxLen);
}

export function sanitizeDisplayText(value: unknown, fallback: string, maxLen: number): string {
  if (typeof value !== 'string') {
    return fallback;
  }
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, maxLen) : fallback;
}
