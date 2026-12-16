# Changelog

## [Unreleased]

## [0.1.0] - 2026-12-16

First version.

- Rules file (`rulesPath`): named deliveries (webhook or log) and rules with mode, interval, time window, optional
  HTTP check, prompt template, recipients (session key, delivery, address) and limits (per day, failures, quiet
  after activity). Re-read on change.
- Scheduler service (1-minute tick): interval, then window, then limits, then recipient in turn, then check, then an
  agent turn in the recipient's session (`runtime.subagent.run`, not delivered), then decline (`NO_REPLY`, `SKIP`,
  `HEARTBEAT_OK`, silent) or deliver.
- Activity from `model_call_started`, which needs no conversation-access grant. A nudge's own turn is excluded. A
  person's turn marks the last nudge answered.
- JSONL log and state in the plugin state dir; operator API under gateway auth: `status`, `log`, `run` (force,
  dry run, outside reason, named recipient).
- Verified on OpenClaw 2026.11.1 in a throwaway gateway (docs/SPIKE.md).
