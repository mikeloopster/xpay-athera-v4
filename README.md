# XMARKETS / Atherax Pay

M-Pesa Daraja STK Push gateway and admin dashboard (`com.aistudio.xmarkets.kmpqzx`).
Vite + React frontend, Node API that runs both as **Vercel serverless functions** (`/api`) and as a local **Express** server (`server.ts`).

```
api/                 Vercel functions (thin re-exports; file path = URL)
server/routes/       ALL route logic (shared by Vercel and Express)
server/http.ts       Adapter: CORS, security headers, JSON body, error boundary
server/db.ts         Ledger queries (async)      server/sql.ts   Storage drivers
server/auth.ts       Admin auth                  server/daraja.ts  Safaricom client
shared/fees.ts       Tiered fee + Kenyan phone normalisation
src/                 Frontend
```

## Routes

| Route | Function |
|---|---|
| `GET /health` (rewritten to `/api/health`) | `api/health.ts` |
| `GET /api/status` | `api/status.ts` |
| `POST /api/payments/stk-push` | `api/payments/stk-push.ts` |
| `POST /api/payments/callback` | `api/payments/callback.ts` |
| `GET /api/payments/status/:checkoutRequestId` | `api/payments/status/[checkoutRequestId].ts` |
| `GET /api/admin/auth-state`, `POST /api/admin/setup`, `login`, `logout`, `GET overview`, `webhooks` | `api/admin/*.ts` |

## Local development

```bash
npm install --legacy-peer-deps
cp .env.example .env     # fill in MPESA_* values
npm run dev              # http://localhost:3000 (Express + Vite, SQLite file in ./data)
npm run lint             # strict type-check
```

## Deploy to Vercel

1. Push to GitHub and import the repo in Vercel (`vercel.json` sets framework, install command `npm install --legacy-peer-deps`, output `dist`).
2. **Create a Turso database** and set `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` (see below).
3. Add environment variables (Production): `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_PASSKEY`,
   `MPESA_CALLBACK_URL=https://<production-domain>/api/payments/callback`, `MPESA_CALLBACK_TOKEN`, `ADMIN_PASSCODE`,
   optionally `PAYMENT_API_KEY`, `CORS_ALLOWED_ORIGINS`. Non-secret defaults already match production
   (`MPESA_ENV=production`, shortcode `6080569`, till `7423034`, `CustomerBuyGoodsOnline`, fee phone `254706555747`).
4. Redeploy, then verify: `GET /health`, `GET /api/status` (check `storage.mode` is `turso`, `storage.healthy` is `true`).

## Persistence on Vercel

| Storage | Works on Vercel? | Notes |
|---|---|---|
| SQLite file in the project (`./data`) | No | Function filesystem is read-only |
| SQLite in `/tmp` | Runs, but **not safe** | Per instance, wiped on cold start; a callback can land on an instance that never saw the transaction. Fallback only, reported as `ephemeral-tmp` in `/api/status` |
| **Turso (hosted SQLite / libSQL)** | **Yes (recommended)** | Same SQL, durable, shared by all instances. Set `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` |
| Postgres / Redis | Yes | Only `server/db.ts` + `server/sql.ts` would need replacing |

Also stateless-by-design on serverless: admin sessions and the per-phone STK limit are stored in the database;
the per-IP limiters are in-memory and best-effort per instance (add a Vercel Firewall rate-limit rule for a hard global cap).
