import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { gatewayEffects } from './gateway.js';
import { registerHttp } from './http.js';
import { Nudger } from './nudger.js';
import { loadRules } from './rules.js';
import { Store } from './store.js';

const TICK_MS = 60_000;

type Shared = {
  live?: { nudger: Nudger; store: Store };
  timer?: ReturnType<typeof setInterval>;
  seenRuns: Set<string>;
};

/**
 * Process-wide, on globalThis: the gateway calls register() several times and can load the module more than once
 * (each with its own module scope); hooks may be bound to a different instance than the service and the HTTP
 * route (seen on 2026.11.1). One scheduler and one store per process.
 */
const KEY = Symbol.for('@randuhmm/openclaw-nudge');
const g = globalThis as unknown as Record<symbol, Shared | undefined>;
const shared: Shared = (g[KEY] ??= { seenRuns: new Set() });

export default definePluginEntry({
  id: 'nudge',
  name: 'Nudge',
  description: 'Scheduled, rate-limited agent check-ins delivered to a person (text or voice)',
  register(api) {
    const cfg = (api.pluginConfig ?? {}) as { rulesPath?: string; httpPath?: string; allowedEnv?: string[]; allowedHosts?: string[] };
    const policy = { allowedEnv: cfg.allowedEnv, allowedHosts: cfg.allowedHosts };
    const rulesPath = cfg.rulesPath ?? join(api.rootDir!, 'nudge-rules.json');
    const base = (cfg.httpPath ?? '/nudge/').replace(/\/?$/, '/');

    // Validate at load so a bad file is reported at gateway start, not on the first tick.
    let rules = loadRules(rulesPath, process.env, policy);
    let rulesMtime = statSync(rulesPath).mtimeMs;
    api.logger.info(`nudge: ${rules.rules.length} rule(s) from ${rulesPath} (${rules.rules.map((r) => `${r.id}:${r.mode}`).join(', ')})`);

    const reloadIfChanged = () => {
      const m = statSync(rulesPath).mtimeMs;
      if (m === rulesMtime) return;
      try {
        rules = loadRules(rulesPath, process.env, policy);
        rulesMtime = m;
        shared.live?.nudger.setRules(rules);
        api.logger.info(`nudge: reloaded ${rules.rules.length} rule(s)`);
      } catch (e) {
        api.logger.warn(`nudge: kept the previous rules; ${e instanceof Error ? e.message : String(e)}`);
        rulesMtime = m;
      }
    };

    api.registerService({
      id: 'nudge-scheduler',
      start(ctx) {
        if (shared.timer) clearInterval(shared.timer);
        const store = new Store(join(ctx.stateDir, 'nudge'));
        const live = { store, nudger: new Nudger(rules, store, gatewayEffects(api)) };
        shared.live = live;
        let busy = false;
        const timer = setInterval(async () => {
          if (busy) return; // a long agent turn must not overlap the next pass
          busy = true;
          try {
            reloadIfChanged();
            store.prune(new Date());
            await live.nudger.tick();
          } catch (e) {
            api.logger.warn(`nudge: tick failed: ${e instanceof Error ? e.message : String(e)}`);
          } finally {
            busy = false;
          }
        }, TICK_MS);
        timer.unref?.();
        shared.timer = timer;
      },
      stop() {
        if (shared.timer) clearInterval(shared.timer);
        shared.timer = undefined;
        shared.live = undefined;
      },
    });

    // A person's turn in a recipient's session: the "recently active" rule, and marks the nudge answered.
    // model_call_started carries the session and trigger but no conversation content, so it needs no
    // hooks.allowConversationAccess grant (before_agent_run and agent_end do, for non-bundled plugins).
    // It fires for every model call in a run; each run is noted once.
    api.on('model_call_started', async (_event, ctx) => {
      const seen = shared.seenRuns;
      if (ctx.runId) {
        if (seen.has(ctx.runId)) return;
        seen.add(ctx.runId);
        if (seen.size > 500) seen.delete(seen.values().next().value!);
      }
      api.logger.debug?.(`nudge: run ${ctx.runId} in ${ctx.sessionKey} (trigger ${ctx.trigger ?? '-'})`);
      shared.live?.nudger.noteTurn(ctx.sessionKey, { jobId: ctx.jobId, trigger: ctx.trigger });
    });

    registerHttp(api, base, () => shared.live);
  },
});
