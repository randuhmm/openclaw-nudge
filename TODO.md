# TODO

- [ ] `channel` delivery: send through an OpenClaw channel (`runtime.channel` outbound, with TTS) for setups
      without a webhook relay.
- [ ] CLI (`openclaw nudge status|log|run`) over the operator API.
- [ ] Per-recipient windows and quiet hours (now per rule).
- [ ] Publish to ClawHub and npm after a few weeks in use: the Publish workflow is manual-only (tags only pin git
      installs). Needs the `CLAWHUB_TOKEN` secret and npm trusted publishing for `publish.yml` (no npm token).
