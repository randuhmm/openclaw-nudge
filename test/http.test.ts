import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { makeHandler } from '../src/http.js';
import { Nudger } from '../src/nudger.js';
import { effects, LA_11AM, rules, store } from './helpers.js';

function req(method: string, url: string, body?: unknown) {
  const r = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as Readable & { method: string; url: string };
  r.method = method;
  r.url = url;
  return r as never;
}
function res() {
  const out = { statusCode: 0, body: '', setHeader() {}, end(b: string) { out.body = b; } };
  return out;
}

describe('HTTP API', () => {
  const s = store();
  const n = new Nudger(rules(), s, effects(), () => LA_11AM);
  const h = makeHandler('/nudge/', () => ({ nudger: n, store: s }));

  it('runs a rule, then shows status and the log', async () => {
    let r = res();
    await h(req('POST', '/nudge/run', { rule: 'kitchen', dryRun: true }), r as never);
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ acted: true, entry: { outcome: 'dry_run' } });
    r = res();
    await h(req('GET', '/nudge/status'), r as never);
    expect(JSON.parse(r.body).rules[0]).toMatchObject({ id: 'kitchen', mode: 'on', recipients: ['Jonny', 'Lily'], last: { why: 'dry_run' } });
    r = res();
    await h(req('GET', '/nudge/log?days=1'), r as never);
    expect(JSON.parse(r.body).entries).toHaveLength(1);
  });

  it('rejects bad requests', async () => {
    for (const [m, u, b, code] of [
      ['POST', '/nudge/run', {}, 400],
      ['POST', '/nudge/run', { rule: 'nope' }, 404],
      ['GET', '/nudge/what', undefined, 404],
    ] as const) {
      const r = res();
      await h(req(m, u, b), r as never);
      expect(r.statusCode).toBe(code);
    }
    expect(await h(req('GET', '/other'), res() as never)).toBe(false);
    const r = res();
    await makeHandler('/nudge/', () => undefined)(req('GET', '/nudge/status'), r as never);
    expect(r.statusCode).toBe(503);
  });
});
