# Google Health Data Coverage

Issue [#3](https://github.com/davidmosiah/google-health-mcp/issues/3) closed
2026-08-03 after the first external redacted live report (@maxgow). The timed
second-report window on [#21](https://github.com/davidmosiah/google-health-mcp/issues/21)
closed **1/2** on 2026-08-08 — [proof-loop-status.md](./proof-loop-status.md).
Further reports go to [#2](https://github.com/davidmosiah/google-health-mcp/issues/2).

The connector ships a local catalog captured from the official
[Google Health API data types](https://developers.google.com/health/data-types)
page. The catalog includes the official data type name, kind, operation list,
scope family and the read-only connector operations this MCP can validate.

### Confirmed dailyRollUp product caps (`window_size_days * page_size`)

| data type | maxDurationDays | source |
| --- | --- | --- |
| `nutrition-log` | 90 | issue #15 |
| `total-calories` | 14 | issue #18 / @maxgow |

Unknown types are not clamped. The client clamps `page_size` for known caps
instead of forwarding Google's `INVALID_ROLLUP_QUERY_DURATION`.

## Static Plan

Anyone can generate the plan without Google OAuth:

```bash
npx -y google-health-mcp-unofficial coverage --json
```

The static plan does not call Google APIs. It returns the data types and the
read-only operations that should be checked later with a real account.

## One-type example

In your MCP client, select this connector and ask about support for steps.
For a structured answer the host can send these arguments to
`google_health_data_type_coverage`.

```json
{"live": false, "data_types": ["steps"], "response_format": "json"}
```

Here is the expected subset of the report for the bundled catalog. This is
a worked example. It contains no live account results.

```json
{
  "mode": "plan",
  "totals": {
    "data_types": 1,
    "operations": 3,
    "ok": 0,
    "error": 0,
    "skipped": 3
  }
}
```

Read `data_types[0].supports` for the three connector operations
(`list`, `reconcile`, `rollup`). The upstream names in
`official_operations` can differ. The row's scope describes a requirement.
Use a separate local status check to inspect granted scopes. Plan mode reads the bundled table without
contacting Google. Your chat client still handles the prompt and response.

| What the user asks | Next step |
| --- | --- |
| “Can this connector check steps?” | Show the plan above. Stop after reporting the supported operations. |
| “Can you check my steps?” | If the intent is unclear, ask whether they want the catalog or an account reading and for what date. Keep live mode off pending clarification. |
| “I saw three skipped checks. Was I inactive?” | Explain that no measurements were requested. Never turn a skipped check, unavailable date or failed read into zero steps. |

After an explicitly requested, authorized **live coverage check**, an
`ok` result refers to an operation. Its point-count bucket describes the
response to that particular query. Neither gives a daily step total.
Preserve individual errors and distinguish an empty response from an
unavailable source. Keep account data and credentials out of issues.

For maintainers, the [input schema](../src/schemas/common.ts),
[tool routing](../src/tools/google-health-tools.ts) and
[steps catalog entry](../src/constants.ts) define this example.

## Live Read-Only Validation

After setup and OAuth:

```bash
npx -y google-health-mcp-unofficial coverage --live --json --date YYYY-MM-DD
```

To narrow the report:

```bash
npx -y google-health-mcp-unofficial coverage --live --json \
  --date YYYY-MM-DD \
  --data-source-family google-wearables \
  --data-types steps,sleep,heart-rate
```

Live mode calls only read operations:

- `listDataPoints`
- `reconcileDataPoints`
- `dailyRollUp`

It does not include raw Google Health payloads, personal health measurements,
OAuth tokens, client secrets or local file paths. Results are summarized as
operation status plus point-count buckets such as `none`, `single` or
`multiple`.

## MCP Tool

Agents can call:

```text
google_health_data_type_coverage
```

Default mode returns the static plan. Set `live: true` only after the user has
completed OAuth and explicitly asks for live validation.

## Public Issue Rules

Before pasting output into a public issue, review the JSON yourself.

Do not share:

- OAuth access tokens, refresh tokens or token files.
- Google Cloud client secrets.
- Local config paths, token paths or home-directory paths.
- Raw personal health measurements.
- Full API responses containing private health data.
