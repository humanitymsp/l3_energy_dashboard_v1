# Migrations

`database/schema.sql` is applied **only when a database is created empty** —
the first boot of a brand-new site. Every schema change after that goes here,
or each property drifts to its own private schema.

## Rules

1. **Filenames are ordered and zero-padded**: `0001_description.sql`,
   `0002_...`. They are applied in filename order.
2. **Applied migrations are immutable.** The runner stores a checksum and
   refuses to start if a file changes after being applied. To correct a
   mistake, add a new migration.
3. **Keep them backwards compatible where possible.** The backend may be
   restarted before or after the migration runs depending on deploy order.
   Prefer additive changes (new nullable column) over destructive ones.
4. **Also update `schema.sql`** so a brand-new site gets the same result
   without replaying history. The two must agree.

## Running

```bash
cd backend
npm run migrate:status   # what is pending
npm run migrate          # apply pending migrations
```

On a site server the backend applies pending migrations automatically at
startup unless `RUN_MIGRATIONS_ON_BOOT=false`. Startup aborts if a migration
fails — better than serving traffic against a half-migrated schema.

Concurrency is handled with a Postgres advisory lock, so two containers
starting at once cannot both apply the same migration.
