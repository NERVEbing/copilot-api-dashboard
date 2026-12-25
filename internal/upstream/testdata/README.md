# Upstream contract fixtures

Synthetic, credential-free examples based on caozhiyuan/copilot-api release
`v2.10.10`, commit `1c250febe33319d44e108711941e68670af4b50b`, inspected on
2026-12-07:

- `packages/runtime/src/auth/github/get-copilot-usage.ts`
- `src/routes/usage/route.ts`
- `src/routes/token-usage/route.ts`
- `src/lib/token-usage/period.ts`
- `src/lib/token-usage/queries.ts`
- `src/lib/token-usage/retention.ts`
- `src/lib/auth/request-auth.ts`
- `src/lib/auth/api-key-policy.ts`

These fixtures verify decoding and field mapping. They are not captured live
responses and do not establish deployment acceptance. The examples use the
native `byModel`, `request_count`, nullable AIU, integer cost nanos, and pagination
fields. Model entries include nullable average TTFT and output speed. Event
entries include request ID, TTFT, duration, outcome, output speed, User-Agent,
root session ID, API key metadata (`api_key_id`, `api_key_name`), and the
`/admin/token-usage/events` `upstream_credential` field.
The Dashboard currently decodes duration and outcome for display; the other
fields are ignored. Missing or null timing remains unavailable, rather than zero.
Unknown upstream fields are ignored; missing account identity or required dataset
structure is rejected.

The synthetic `/models` fixture follows caozhiyuan/copilot-api release `v2.11.5`,
commit `8c5cea25a958317f87c1d6889d795d3842326ac3`, inspected on 2026-12-25.
It covers the list response shared by `/models` and `/admin/models`.

- `src/server.ts`
- `src/routes/models/route.ts`
- `src/routes/models/default-models.ts`
- `src/routes/models/model-discovery.ts`

Quota calculations follow Microsoft VS Code's `getQuotaUsage` at commit
`3ac0f0563e382d8e3480c787d04a2d05afca6746`, inspected on 2026-10-26, in
`src/vs/workbench/services/chat/common/chatEntitlementService.ts`. The client
accepts numeric or numeric-string entitlements and preserves `has_quota`.
Frontend tests cover independent credits, fractional remaining quotas,
percentage-only snapshots, zero entitlement, and unavailable pooled quotas.
