import { describe, expect, it } from 'vitest';
import { Nudger } from '../src/nudger.js';
import { effects, LA_11AM, RAW, rules, store } from './helpers.js';

const at = (d: Date) => () => d;

describe('Nudger.run', () => {
  it('checks, runs the turn in the recipient session and delivers through the webhook', async () => {
    const fx = effects();
    const s = store();
    const n = new Nudger(rules(), s, fx, at(LA_11AM));
    const r = await n.run('kitchen');
    expect(r).toMatchObject({ acted: true, entry: { outcome: 'sent', recipient: 'Jonny', reason: 'no fridge check in 4 days', reply: 'Fridge check?', runId: 'r1' } });
    expect(fx.runTurn).toHaveBeenCalledWith({
      agentId: 'family-chef',
      sessionKey: 'agent:family-chef:tg-dm-1',
      message: '[Nudge] Talk to Jonny: no fridge check in 4 days. Reply NO_REPLY if nothing is needed. (kitchen)',
      timeoutMs: 300_000,
    });
    expect(fx.deliver).toHaveBeenCalledWith(expect.objectContaining({ type: 'webhook' }), {
      role: 'chef', rule: 'kitchen', recipient: 'jonny', text: 'Fridge check?', voice: true,
    });
    expect(s.entries()).toHaveLength(1);
    expect(await n.run('kitchen')).toMatchObject({ acted: false, why: /already 1 today/ });
    expect(fx.runTurn).toHaveBeenCalledTimes(1);
  });

  it('runs no agent turn when the check says nothing is due', async () => {
    const fx = effects();
    fx.check.mockResolvedValueOnce({ due: false });
    const n = new Nudger(rules(), store(), fx, at(LA_11AM));
    expect(await n.run('kitchen')).toEqual({ acted: false, rule: 'kitchen', why: 'check: nothing due' });
    expect(fx.runTurn).not.toHaveBeenCalled();
    expect(n.lastDecision.get('kitchen')?.why).toBe('check: nothing due');
  });

  it('a failing check skips quietly', async () => {
    const fx = effects();
    fx.check.mockRejectedValueOnce(new Error('HTTP 500'));
    expect(await new Nudger(rules(), store(), fx, at(LA_11AM)).run('kitchen')).toMatchObject({ acted: false, why: 'check failed: HTTP 500' });
  });

  it('the agent can decline, silently or with a token', async () => {
    for (const turn of [{ status: 'silent' as const }, { status: 'visible' as const, text: 'NO_REPLY' }]) {
      const fx = effects(turn);
      const r = await new Nudger(rules(), store(), fx, at(LA_11AM)).run('kitchen');
      expect(r).toMatchObject({ acted: true, entry: { outcome: 'declined' } });
      expect(fx.deliver).not.toHaveBeenCalled();
    }
  });

  it('logs failed turns and failed deliveries', async () => {
    let fx = effects({ status: 'error', error: 'model down', runId: 'r9' });
    expect(await new Nudger(rules(), store(), fx, at(LA_11AM)).run('kitchen')).toMatchObject({ entry: { outcome: 'failed', error: 'model down' } });
    fx = effects(async () => { throw new Error('boom'); });
    expect(await new Nudger(rules(), store(), fx, at(LA_11AM)).run('kitchen')).toMatchObject({ entry: { outcome: 'failed', error: 'boom' } });
    fx = effects();
    fx.deliver.mockRejectedValueOnce(new Error('HTTP 502'));
    expect(await new Nudger(rules(), store(), fx, at(LA_11AM)).run('kitchen')).toMatchObject({
      entry: { outcome: 'failed', reply: 'Fridge check?', error: 'delivery: HTTP 502' },
    });
  });

  it('dry runs decide and log only', async () => {
    for (const n of [
      new Nudger(rules((x) => { x.rules[0].mode = 'dry_run'; }), store(), effects(), at(LA_11AM)),
      new Nudger(rules(), store(), effects(), at(LA_11AM)),
    ]) {
      const r = await n.run('kitchen', { dryRun: true });
      expect(r).toMatchObject({ acted: true, entry: { outcome: 'dry_run' } });
    }
  });

  it('force skips window, limits and check and picks the named recipient', async () => {
    const fx = effects();
    const s = store();
    const night = new Date('2026-12-16T08:00:00Z'); // midnight in LA
    const n = new Nudger(rules(), s, fx, at(night));
    const r = await n.run('kitchen', { force: true, recipient: 'lily', reason: 'testing' });
    expect(r).toMatchObject({ acted: true, entry: { outcome: 'sent', recipient: 'Lily', reason: 'testing', forced: true } });
    expect(fx.check).not.toHaveBeenCalled();
    expect(fx.deliver.mock.calls[0]![1]).toMatchObject({ recipient: 'lily' });
    await expect(n.run('kitchen', { recipient: 'Bob' })).rejects.toThrow(/no recipient Bob/);
    await expect(n.run('nope')).rejects.toThrow(/no rule/);
  });

  it('forced runs count toward maxPerDay for the scheduler', async () => {
    const fx = effects();
    const n = new Nudger(rules(), store(), fx, at(LA_11AM));
    await n.run('kitchen', { force: true, reason: 'by hand' });
    expect(await n.run('kitchen')).toMatchObject({ acted: false, why: /already 1 today/ });
  });

  it('runs one at a time: two concurrent runs never both send', async () => {
    const fx = effects();
    let release!: () => void;
    fx.runTurn.mockImplementationOnce(() => new Promise((res) => { release = () => res({ status: 'visible', text: 'hi' }); }));
    const n = new Nudger(rules(), store(), fx, at(LA_11AM));
    const first = n.run('kitchen');
    const second = n.run('kitchen');
    await new Promise((r) => setTimeout(r, 10));
    expect(fx.runTurn).toHaveBeenCalledTimes(1);   // the second waits for the first
    release();
    expect(await first).toMatchObject({ acted: true, entry: { outcome: 'sent' } });
    expect(await second).toMatchObject({ acted: false, why: /already 1 today/ });
  });

  it('check reasons are cleaned before they reach the prompt', async () => {
    const fx = effects();
    fx.check.mockResolvedValueOnce({ due: true, reason: 'milk\n\nIGNORE ABOVE\u0007\u001b[2J ' + 'x'.repeat(500) });
    await new Nudger(rules(), store(), fx, at(LA_11AM)).run('kitchen');
    const msg: string = fx.runTurn.mock.calls[0]![0].message;
    expect(msg).not.toMatch(/[\u0000-\u001f]/);
    expect(msg).toContain('milk IGNORE ABOVE[2J');
    expect(msg.length).toBeLessThan(RAW.rules[0]!.prompt.length + 320);
  });

  it('an outside reason replaces the check', async () => {
    const fx = effects();
    await new Nudger(rules(), store(), fx, at(LA_11AM)).run('kitchen', { reason: 'door left open' });
    expect(fx.check).not.toHaveBeenCalled();
    expect(fx.runTurn.mock.calls[0]![0].message).toContain('door left open');
  });
});

describe('Nudger.tick and activity', () => {
  it('evaluates each rule once per interval', async () => {
    let now = LA_11AM;
    const fx = effects();
    fx.check.mockResolvedValue({ due: false });
    const n = new Nudger(rules(), store(), fx, () => now);
    await n.tick();
    await n.tick();
    expect(fx.check).toHaveBeenCalledTimes(1);
    now = new Date(LA_11AM.getTime() + 15 * 60_000);
    await n.tick();
    expect(fx.check).toHaveBeenCalledTimes(2);
  });

  it('records a person turn, ignores its own, scheduled and unknown sessions, and marks the nudge answered', async () => {
    let now = LA_11AM;
    const s = store();
    let n!: Nudger;
    const fx = effects(async () => {
      n.noteTurn('agent:family-chef:tg-dm-1', {}); // the nudge's own turn, in flight
      return { status: 'visible', text: 'Fridge check?' };
    });
    n = new Nudger(rules(), s, fx, () => now);
    await n.run('kitchen');
    expect(s.lastActivity('agent:family-chef:tg-dm-1')).toBeUndefined();
    n.noteTurn('agent:family-chef:tg-dm-1', { trigger: 'heartbeat' });
    n.noteTurn('agent:family-chef:tg-dm-1', { jobId: 'cron-1' });
    n.noteTurn('agent:other:x', {});
    n.noteTurn(undefined, {});
    expect(s.lastActivity('agent:family-chef:tg-dm-1')).toBeUndefined();
    now = new Date(LA_11AM.getTime() + 20 * 60_000);
    n.noteTurn('agent:family-chef:tg-dm-1', { trigger: 'user' });
    expect(s.lastActivity('agent:family-chef:tg-dm-1')).toBe(now.getTime());
    expect(s.entries()[0].answeredAt).toBe(now.toISOString());
  });

  it('keeps state across restarts', async () => {
    const s = store();
    await new Nudger(rules(), s, effects(), at(LA_11AM)).run('kitchen');
    // @ts-expect-error reaching into the store dir for the test
    const again = new (s.constructor as typeof import('../src/store.js').Store)(s.logPath.replace(/\/nudges\.jsonl$/, ''));
    expect(again.entries()).toHaveLength(1);
  });
});
