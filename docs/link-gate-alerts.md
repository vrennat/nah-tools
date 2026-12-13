# Link gate alerts

In the Cloudflare dashboard, go to **Observability > Alerts > Monitors** (beta).
Choose **Workers Logs** (`logs.workersLogs`), scope each monitor to the
`nah-tools` Worker, and select email as the destination. We haven't verified
whether this account's plan exposes the dataset. Take the exact column and
attribute names from the dataset picker. Use exact equality on the top-level
`alert` field and count matching log lines.

These starting thresholds are unmeasured guesses.

| Monitor | Filter | Window | Threshold | Meaning and first checks |
| --- | --- | --- | --- | --- |
| Link gate model failure | `alert` = `model_failure` | 10 minutes | Count > 4 | The model could not check a destination. A single create or change proceeds unchecked, a bulk entry is refused, and a recheck leaves the link active. Check the logged reason. |
| Link gate daily cap reached | `alert` = `daily_cap_reached` | 15 minutes | Count > 0 | The site-wide limit refused a check. Compare today's D1 call count with the configured cap and look for traffic spikes. The count resets at midnight UTC. |
| Link gate counter failure | `alert` = `counter_failure` | 15 minutes | Count > 0 | A counter read, counter write, or network key step failed. A daily limit may not apply to that call. Check the logged reason. |

Workers Issues (`observability.issues.enabled`) is a fallback that picks up
`console.error` lines. It is disabled here. Review privacy before enabling it
because it records failure context.
