# CLAUDE.md

OpenClaw plugin `nudge` (`@randuhmm/openclaw-nudge`): scheduled, rate-limited agent check-ins. Read README.md
(behaviour, rules file, API) and docs/SPIKE.md (OpenClaw 2026.11 facts the design rests on) first.

```bash
npm ci
npm run typecheck && npm test && npm run build && npm run plugin:validate
```

| File | Role |
|---|---|
| `src/rules.ts` | rules file types, validation, prompt rendering, decline tokens |
| `src/engine.ts` | pure decisions: window, limits, recipient turn order (fake-clock tests) |
| `src/nudger.ts` | the pipeline per rule; effects injected (check, agent turn, delivery) |
| `src/gateway.ts` | real effects: HTTP check, `runtime.subagent` turn, webhook POST |
| `src/store.ts` | JSONL log + state.json in the plugin state dir |
| `src/http.ts` | operator API (`/nudge/status`, `log`, `run`) under gateway auth |
| `src/index.ts` | entry: service, `model_call_started` hook, route; state shared on `globalThis` |

Rules:
- Keep `activation.onStartup: true` in the manifest; a test guards it.
- `dist/` is committed (git installs); rebuild before committing.
- Test a build in a real gateway by installing an `npm pack` tarball, never by editing a production install.
