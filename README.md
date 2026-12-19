# openclaw-nudge

> **Experimental (0.x).** Used daily by its author and still changing; rules, config and the HTTP API may change
> without notice before 1.0. Not on npm yet: install from a git tag.

An [OpenClaw](https://github.com/openclaw/openclaw) plugin for **scheduled, rate-limited agent check-ins**. A rule
asks an agent to start a conversation with a person (a "nudge"). The plugin:

- runs the turn **in that person's own session**, so when they answer, the agent remembers what it asked;
- delivers the reply as text or a voice note through a webhook;
- lets the agent decline (`NO_REPLY`) when there turns out to be nothing worth saying;
- logs every nudge, and when the person answered.

It fills a gap OpenClaw leaves to plugins
([openclaw/openclaw#11018](https://github.com/openclaw/openclaw/issues/11018), closed "better as a community
plugin"). Cron jobs and heartbeats can run a turn on a schedule, but they have no daily caps, no "quiet if the
person was just here" rule, no per-person turn-taking and no nudge log, and they deliver only through OpenClaw's own
channels.

## How a rule runs

Every minute the scheduler takes each rule whose `every` interval has passed and goes through these steps:

1. **Window:** only between `window.start` and `window.end` in `window.tz`.
2. **Limits:**
   - at most `maxPerDay` nudges a day (sent, declined and dry runs all count);
   - no more tries after `maxFailuresPerDay` failures;
   - skip anyone who used their session in the last `quietAfterActivityHours`.
3. **Recipient:** recipients take turns; the one this rule reached longest ago goes next.
4. **Check** (optional): `GET check.url` must answer `{"due": true, "reason": "..."}`. When nothing is due, no model
   call is made. This is the cheap gate; put the real condition here (a stale fridge check, an unplanned day, an
   open PR).
5. **Agent turn:** the rule's `prompt` (with `{recipient}`, `{reason}`, `{rule}` filled in) runs as a turn in the
   recipient's `sessionKey`, without OpenClaw delivering it.
6. **Decline:** a silent reply, or one of `NO_REPLY`, `SKIP`, `HEARTBEAT_OK`, is logged as `declined` and nothing is
   sent.
7. **Deliver:**
   - `webhook` POSTs `{rule, recipient, text, voice, ...extra}`, with a bearer token from `tokenEnv`; any 2xx counts
     as delivered.
   - `log` only logs.

A person's own turn in a recipient session (any agent run there that the plugin didn't start itself) counts as
activity for the quiet rule, and marks the last nudge in that session as answered.

## Install

```bash
openclaw plugins install --force --accept-capabilities git:github.com/randuhmm/openclaw-nudge@v0.2.0
```

Then point the plugin at a rules file in `openclaw.json`:

```json
{ "plugins": { "entries": { "nudge": { "enabled": true, "config": { "rulesPath": "/config/nudge-rules.json" } } } } }
```

The rules file is re-read when it changes; no restart is needed. A bad edit is logged, and the previous rules stay
in force. See [`nudge-rules.example.json`](nudge-rules.example.json).

## Verifying a release

From 0.3.0 on, every release is built once by GitHub Actions from its tag (see `.github/workflows/publish.yml`):

- **npm:** published with provenance through npm trusted publishing (no long-lived token). After installing,
  `npm audit signatures` checks it; npmjs.com shows the commit and workflow that built it.
- **GitHub release:** the same tarball, with a signed build attestation:
  `gh attestation verify randuhmm-openclaw-nudge-0.3.0.tgz --repo randuhmm/openclaw-nudge`
- **Tags** from 0.3.0 on are signed with a maintainer SSH key listed in `.github/allowed_signers`:
  `git -c gpg.ssh.allowedSignersFile=.github/allowed_signers verify-tag v0.3.0` (in a clone; prints `Good "git" signature`).
- **Git installs** load the committed `dist/index.js`. CI fails if it differs from what the source builds to, and
  each release's notes list its sha256, so you can pin it: `sha256sum <checkout>/dist/index.js`.

## Rules file

| Field | Meaning |
|---|---|
| `deliveries.<name>` | `{type: "webhook", url, tokenEnv?, voice?, extra?, timeoutMs?}` or `{type: "log"}` |
| `rules[].id` | lower-case id |
| `rules[].agentId` | the agent that speaks; every recipient's `sessionKey` must be one of its sessions (`agent:<agentId>:...`) |
| `rules[].mode` | `off` (default), `dry_run` (decide and log only), `on` |
| `rules[].every` | evaluation interval, `15m`, `1h`, `1d` (at least `1m`) |
| `rules[].window` | `{start: "HH:MM", end: "HH:MM", tz?}`; may wrap midnight |
| `rules[].check` | `{url, timeoutMs?, tokenEnv?}`, answering `{due, reason?}` |
| `rules[].prompt` | the turn's message; tell the agent to answer `NO_REPLY` when there's nothing to say |
| `rules[].recipients[]` | `{name, sessionKey, delivery, address?}`; `address` is what the webhook gets as `recipient` (default `name`) |
| `rules[].limits` | `{maxPerDay: 1, quietAfterActivityHours: 24, maxFailuresPerDay: 3}` |
| `rules[].turnTimeoutMs` | how long to wait for the agent (default 300000) |

Any string may contain `${NAME}`, replaced with the gateway's environment variable `NAME` when the file loads (an
unset one is an error), so a tracked rules file can keep chat ids out of git.

**What a rules file may reach** (plugin config, so the rules file can't widen it):
- `${NAME}` and `tokenEnv` may only name variables starting with `NUDGE_`, or listed in `allowedEnv`. The gateway's
  own secrets (model API keys, the gateway token) are out of reach unless you list them, so give the nudge its own
  variables (e.g. `NUDGE_RELAY_TOKEN`).
- `allowedHosts`: when set, every check and webhook URL must use one of these host names.
- URLs must be `http(s)` and carry no credentials.

```json
{ "plugins": { "entries": { "nudge": { "config": {
  "allowedEnv": [], "allowedHosts": ["telegram-relay", "kitchen"]
} } } } }
```

The check's `reason` and the operator API's `reason` are cleaned (one line, printable, at most 300 characters)
before they go into the prompt. The agent's reply is delivered as written, and the turn runs with the agent's
normal tools: write the prompt so it changes nothing without asking, and keep `mode: dry_run` until you trust it.

**Session keys.**
- A person's conversation is the session their messages already use. Name it exactly:
  `openclaw sessions --agent <id>` lists them.
- A client of the OpenAI-compatible API that sends the `user` field gets `agent:<agentId>:openai-user:<user>`.
- A client that sends `x-openclaw-session-key` gets whatever key it chose.

## Operator API

Under the gateway's auth (`Authorization: Bearer <gateway token>`):

| | |
|---|---|
| `GET /nudge/status` | rules, modes, each rule's last decision and why |
| `GET /nudge/log?days=14` | the log, newest first |
| `POST /nudge/run` | `{rule, recipient?, reason?, force?, dryRun?}`: run a rule now. `force` skips the window, limits and check; it counts toward `maxPerDay`, so the scheduler won't add more that day. Runs (scheduled or by hand) happen one at a time. `reason` replaces the check, so an outside event can trigger a rule. |

State is kept in `<stateDir>/nudge/`: `nudges.jsonl` (the log, 60 days) and `state.json` (last activity per session,
last evaluation per rule).

## Requirements

- OpenClaw `>=2026.11.1`. Tested on 2026.11.1; it uses `runtime.subagent.run` and `waitForRun` with
  `terminalReply`, and the `model_call_started` hook.
- It needs no `hooks.allowConversationAccess` grant: activity tracking uses `model_call_started`, which carries the
  session and run ids but no conversation content.

## Development

```bash
npm ci
npm run typecheck && npm test && npm run build && npm run plugin:validate
```

`dist/` is committed so git installs work. To try a build in a gateway, run `npm pack` and then
`openclaw plugins install --force --accept-capabilities ./randuhmm-openclaw-nudge-<v>.tgz`. A plain directory
install doesn't find the manifest.

## License

MIT
