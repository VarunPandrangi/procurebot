---
paths:
  - "apps/api/routes/**/*.js"
  - "apps/api/services/**/*.js"
  - "apps/api/db/**/*.js"
  - "apps/api/middleware/**/*.js"
---

# Tenant isolation checklist

You are editing code that can leak one customer's data to another. Before finishing, verify each of these against the code you actually wrote:

1. Every query touching a tenant-scoped table filters `org_id` **in the SQL `where` clause**, sourced from `req.ctx.orgId`.
2. No `orgId`, `organizationId`, or `tenantId` is read from `req.body`, `req.query`, `req.params`, or a socket payload.
3. Fetch-then-check is not isolation. `SELECT * FROM negotiations WHERE id = ?` followed by an `if` is a bug even when the `if` is correct — a second developer will delete the `if`. Scope in the query.
4. `UPDATE` and `DELETE` carry the same `org_id` predicate as `SELECT`. Deletes are the most commonly missed.
5. New tenant-scoped tables declare `org_id` as `NOT NULL` with a foreign key and an index.
6. Aggregates, counts, exports, and PDF generation are scoped too. A count leaks less than a row, but it still leaks.
7. Role checks are separate from tenancy checks. Belonging to the org is not permission to perform the action — verify `req.ctx.role` where the operation is privileged.
8. Error messages don't disclose existence. A negotiation in another org returns 404, never 403 — 403 confirms the record exists.

When you add a route that reads or writes tenant data, add a test proving a user in org A gets 404 for org B's record. That test is not optional and not a follow-up task.
