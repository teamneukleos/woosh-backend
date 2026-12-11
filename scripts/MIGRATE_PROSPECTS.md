# Copy unclaimed creators (staging → production)

One-shot upsert of `CreatorProspect` rows from Neon staging into AWS production.

**Run this from a machine that already talks to production Postgres** (the live API host, or a bastion that uses the same `DATABASE_URL` as the API). Local SSM tunnels kept failing auth even when the API’s credentials were correct.

Do **not** run `prisma migrate reset`, `prisma db push`, or `prisma:seed` on production. Schema is already there.

## What it copies

- Table: `CreatorProspect` only
- Filter: `status = UNCLAIMED` and `graphStatus = ok`
- Match key: `(channel, handle)`
- Inserts new handles; updates metrics / avatar / bio on existing ones
- Fills `contactEmail` only when production has none — never overwrites an existing email
- Does **not** copy claimed profiles, users, brands, invites, lists, or wallets
- Staging schema is `woosh-schema`; production schema is `public` (set in each URL)

Expect about **6,500** rows. `graphPayload` is large; batches of 100. Allow several minutes.

## Files

- Script: `scripts/migrate-prospects-staging-to-prod.ts`
- npm: `prospects:migrate-from-staging`

On `admin-fixes` in `woosh-backend` (or copy that script onto the machine).

```bash
git pull
npm install
```

## Env (do not commit)

```bash
export STAGING_DATABASE_URL="postgresql://USER:PASS@STAGING_HOST/neondb?sslmode=require&schema=woosh-schema"
export PRODUCTION_DATABASE_URL="postgresql://woosh:PASS@RDS_HOST:5432/woosh?schema=public&sslmode=require"
```

`PRODUCTION_DATABASE_URL` must be **exactly** the URL the live API already uses (same user, password, host, db, SSL).

If you run through an SSM tunnel to `127.0.0.1:5433` instead, use `sslmode=disable` on that local URL and add `--allow-local-prod`. Prefer running on the API host so you can skip the tunnel.

Windows cmd (if you must):

```cmd
set "STAGING_DATABASE_URL=postgresql://USER:PASS@HOST/neondb?sslmode=require&schema=woosh-schema"
set "PRODUCTION_DATABASE_URL=postgresql://woosh:PASS@RDS_HOST:5432/woosh?schema=public&sslmode=require"
```

The quotes around `NAME=value` are required in cmd so `&` is not split into extra commands.

## Run

Dry-run (no writes):

```bash
npm run prospects:migrate-from-staging
```

You should see `mode: dry-run`, `matching` ~6533, then progress lines and `created` / `updated` counts. `prod.host` should be the RDS hostname, not Neon.

Then apply:

```bash
npm run prospects:migrate-from-staging -- --apply
```

Done when `done: true` and `mode: apply`.

## After

1. Spot-check a few known handles in production.
2. Open production `/app/creators` — Graph-ok unclaimed cards should appear (100 per page).
3. Unset the staging URL from that shell when finished.

## If it fails

| Message | Meaning |
|---|---|
| `Set STAGING_DATABASE_URL` | Env not in this shell |
| `'sslmode' is not recognized` | cmd ate `&` — use `set "VAR=entire-url"` |
| `Can't reach database server` | Network / Neon asleep / wrong host |
| `Authentication failed` | URL is not the live API’s URL; copy it from the API env |
| `PRODUCTION_DATABASE_URL host is localhost` | Tunnel path; add `--allow-local-prod` or run on the API host instead |
