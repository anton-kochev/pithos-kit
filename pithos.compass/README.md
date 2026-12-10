# Compass

Keep Pi sessions on course. Compass does two things:

- **Budget tripwire.** Each turn (everything the agent does after one message from you) has limits on cost, model calls, delegations, changed lines and new files. When the agent passes one, its next tool call is paused and you see what you asked, what has been spent, and a choice: stop, or continue with the passed limits doubled. Without a UI (print or RPC mode) it always stops.
- **Your words survive compaction.** Compass records every message you type. When Pi compacts the context, the summary starts with your first message and your latest ones, verbatim. It also asks Pi's summarizer to tag each constraint `[user]` or `[agent]`, drop agent-proposed ones you never approved, and record your pushback about cost or scope. After compaction the agent is asked whether the remaining work still fits what you asked.

## Install

Requires Pi **1.0.0 or later**.

```bash
pi install npm:@pithos-kit/compass
```

For local development from a checkout of [`pithos-kit`](https://github.com/anton-kochev/pithos-kit):

```bash
pi install -l ./pithos.compass
```

## Pithos `.pithos` config

```yaml
pi:
  extensions:
    "@pithos-kit/compass": "npm:0.1.0"
```

## Configure

Optional `.pi/compass.json` in the project:

```json
{
  "enabled": true,
  "limits": {
    "costUsd": 5,
    "modelCalls": 150,
    "delegations": 10,
    "changedLines": 800,
    "newFiles": 15
  }
}
```

The values above are the defaults. Unknown fields or out-of-range values produce a warning and keep the default, so a typo never switches the tripwire off.

- `delegations` counts `guild_start` and `guild_handover` calls.
- `changedLines` and `newFiles` are estimated from `edit` and `write` inputs, not from a real diff.

## Command

```text
/compass [status|off|on|--help]
```

- `status` shows this turn's usage against its limits and the session's totals.
- `off` pauses the tripwire for the rest of the session; `on` resumes it.

## Notes

- Messages you send while the agent is running (steering) are recorded for compaction but do not start a new turn budget.
- If the custom compaction fails for any reason, Pi's own compaction runs instead.
