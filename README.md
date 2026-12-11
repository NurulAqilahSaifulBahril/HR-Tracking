# HR-Tracking

我的 HR Portal: onboarding deadlines (stamping, e-CP22, PERKESO, 30/60/90-day reviews, permits), monthly payroll records, yearly reports and letter drafts.

Data is stored in **NUrul_DB** (table `hr_portal_docs`) through pg-proxy. The browser never sees the database token; it only calls this server's `/api/docs` endpoint.

## Run locally

```
node server.js
```

Opens on http://127.0.0.1:3020. Locally the pg-proxy token is read from the HR System's `lib/db.ts` (or set `PG_PROXY_TOKEN`), and no login is needed.

## Deploy (Railway)

Set these variables on the service:

| Variable | Purpose |
| --- | --- |
| `PG_PROXY_TOKEN` | pg-proxy token with write access to NUrul_DB |
| `APP_PASSWORD` | Password for the login prompt (any username). Without it the deployed site stays locked. |

Start command: `npm start`. Health check: `/healthz`.
