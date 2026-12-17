# Changelog

## [Unreleased]

### Supply chain
- Releases are built once from the tag, attested (`gh attestation verify`), published to npm with provenance via
  trusted publishing (the `NPM_TOKEN` secret is no longer used) and attached to a GitHub release whose notes give
  the sha256 of `dist/index.js` for git installs. Publishing waits for approval in the `release` environment.
- CI fails if the committed `dist/` differs from a fresh build; runs `npm audit signatures`; CodeQL
  (security-extended) and OpenSSF Scorecard workflows; Dependabot for actions and npm.
- Every action is pinned by commit SHA, every workflow starts with least-privilege permissions, and the `clawhub`
  CLI is pinned (0.28.0). `repository.url` normalised (npm provenance checks it against the building repo).

## [0.2.0] - 2026-12-16

Security release. **Breaking:** see "Upgrading".

### Security
- `${NAME}` and `tokenEnv` may only name environment variables starting with `NUDGE_` or listed in the new plugin
  option `allowedEnv`. Before, a rules file could put any of the gateway's secrets (API keys, the gateway token)
  into a URL, prompt or bearer header.
- New plugin option `allowedHosts`: every check and webhook URL must use one of these hosts. URLs with credentials
  and non-http(s) schemes are refused.
- A recipient's `sessionKey` must belong to the rule's `agentId` (`agent:<agentId>:...`). The turn always ran as the
  session's agent, so a mismatched rule ran as a different agent than it said.
- Forced runs count toward `maxPerDay`, and runs are serialised, so the API and the scheduler can't both send.
- Check and API reasons are cleaned (one line, printable, 300 characters) before they reach the prompt.

### Fixed
- The Publish workflow published to the agent-acl package on ClawHub; it now uses `randuhmm/openclaw-nudge`.
- SECURITY.md described the agent-acl plugin.

### Upgrading
Rename the variables your rules file uses to `NUDGE_*` (e.g. `tokenEnv: "NUDGE_RELAY_TOKEN"`) or list them in
`allowedEnv`; otherwise the rules file fails to load and no nudges run.

## [0.1.1] - 2026-12-16

- `${NAME}` in any string of the rules file is replaced with that environment variable when the file loads; an
  unset one fails the load (the previous rules stay). Keeps chat ids out of a tracked rules file.
- The Publish workflow runs by hand only: tags pin git installs and publish nothing.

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
