# Data retention and deletion

Parley keeps call data only as long as each business chooses, and lets owners delete a call at any time. See [ADR 0010](adr/0010-tenancy-and-compliance.md) for the design.

## Policy

- **Retention period:** each tenant has `retention_days`, 30 by default and at least 1.
- **What a retention run deletes:**
  - calls that started more than `retention_days` ago;
  - each such call's transcript (turns), its recording row and audio file, and the confirmation texts for its bookings;
  - bookings that ended more than `retention_days` ago, with their texts.
- **What it keeps:** upcoming bookings made by a deleted call. The appointment still happens, but it loses its link to the call.
- **Audit:** each run writes one `retention_purge` audit row per tenant with the counts (no personal data).
- **Owner deletion:** an owner can delete a single call from its page in the dashboard, after a confirm step. That removes the same things for that call and writes a `call_delete` audit row.
- **Not covered:** the audit log itself is not purged by retention. Application logs never contain transcripts at info level, and the gateway masks card numbers, SSNs, emails and phone numbers in any log line.

## Running it

```
pnpm retention:run --dry-run
pnpm retention:run
```

- **Dry run:** `--dry-run` prints what would be deleted per tenant and changes nothing, so it deletes no rows, no files and writes no audit rows.
- **Role:** the command runs with the owner database role (`DATABASE_URL`), because it lists every tenant. Each tenant's work still runs inside that tenant's row-level-security scope.
- **Order of deletion:** recording files are deleted after the database rows. If a file cannot be deleted, the command reports how many and exits with status 1, so a scheduler can alert on it.
- **Scheduling:** no scheduler is set up in this repository. A deployment should run it daily (M6).
