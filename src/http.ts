/**
 * Operator HTTP API under the gateway's auth (gateway token):
 *   GET  {base}status          rules, modes and each rule's last decision
 *   GET  {base}log?days=14      the nudge log, newest first
 *   POST {base}run              {rule, recipient?, reason?, force?, dryRun?}: run a rule now
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';
import type { Nudger } from './nudger.js';
import type { Store } from './store.js';

function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c as string);
    n += b.byteLength;
    if (n > 64 * 1024) throw new Error('payload too large');
    chunks.push(b);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  const v = raw ? JSON.parse(raw) : {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('body must be a JSON object');
  return v as Record<string, unknown>;
}

export function makeHandler(base: string, get: () => { nudger: Nudger; store: Store } | undefined) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const [path, query = ''] = (req.url ?? '').split('?');
    if (!path.startsWith(base)) return false;
    const sub = path.slice(base.length);
    const method = (req.method ?? 'GET').toUpperCase();
    const st = get();
    if (!st) {
      send(res, 503, { error: 'nudge service not started' });
      return true;
    }
    const { nudger, store } = st;

    if (sub === 'status' && method === 'GET') {
      send(res, 200, {
        rules: nudger.getRules().rules.map((r) => ({
          id: r.id,
          agentId: r.agentId,
          mode: r.mode,
          every: r.every,
          window: r.window,
          recipients: r.recipients.map((x) => x.name),
          last: nudger.lastDecision.get(r.id) ?? null,
        })),
      });
      return true;
    }
    if (sub === 'log' && method === 'GET') {
      const days = Number(new URLSearchParams(query).get('days') ?? 14);
      send(res, 200, { entries: store.entries(Date.now() - (Number.isFinite(days) ? days : 14) * 864e5).reverse() });
      return true;
    }
    if (sub === 'run' && method === 'POST') {
      let b: Record<string, unknown>;
      try {
        b = await body(req);
      } catch (e) {
        send(res, 400, { error: e instanceof Error ? e.message : String(e) });
        return true;
      }
      if (typeof b.rule !== 'string') {
        send(res, 400, { error: 'rule is required' });
        return true;
      }
      try {
        const r = await nudger.run(b.rule, {
          force: b.force === true,
          dryRun: b.dryRun === true,
          reason: typeof b.reason === 'string' ? b.reason : undefined,
          recipient: typeof b.recipient === 'string' ? b.recipient : undefined,
        });
        send(res, 200, r);
      } catch (e) {
        send(res, 404, { error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }
    send(res, 404, { error: 'not found' });
    return true;
  };
}

export function registerHttp(api: OpenClawPluginApi, base: string, get: () => { nudger: Nudger; store: Store } | undefined): void {
  api.registerHttpRoute({
    path: base,
    match: 'prefix',
    auth: 'gateway',
    gatewayRuntimeScopeSurface: 'trusted-operator',
    handler: makeHandler(base, get),
  });
}
