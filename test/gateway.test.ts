import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliver, httpCheck, lastAssistantText, runTurnVia } from '../src/gateway.js';

afterEach(() => vi.unstubAllGlobals());

function api(waits: unknown[], messages: unknown[] = []) {
  const sub = {
    run: vi.fn(async () => ({ runId: 'r1', sessionKey: 'k' })),
    waitForRun: vi.fn(async () => waits.shift()),
    getSessionMessages: vi.fn(async () => ({ messages })),
  };
  return { sub, api: { runtime: { subagent: sub } } as never };
}
const p = { agentId: 'a', sessionKey: 'agent:a:s', message: 'hi', timeoutMs: 60_000 };

describe('runTurnVia', () => {
  it('runs undelivered in the session and returns the visible reply', async () => {
    const { sub, api: a } = api([{ status: 'pending' }, { status: 'ok', terminalReply: { disposition: 'visible', text: 'Hello' } }]);
    expect(await runTurnVia(a)(p)).toEqual({ status: 'visible', text: 'Hello', runId: 'r1' });
    expect(sub.run).toHaveBeenCalledWith({ sessionKey: 'agent:a:s', message: 'hi', deliver: false });
    expect(sub.waitForRun).toHaveBeenCalledTimes(2);
  });

  it('maps silent, error and timeout', async () => {
    expect(await runTurnVia(api([{ status: 'ok', terminalReply: { disposition: 'silent' } }]).api)(p)).toEqual({ status: 'silent', runId: 'r1' });
    expect(await runTurnVia(api([{ status: 'error', error: 'x' }]).api)(p)).toEqual({ status: 'error', error: 'x', runId: 'r1' });
    expect(await runTurnVia(api([{ status: 'timeout' }]).api)(p)).toMatchObject({ status: 'error', error: /timed out/ });
  });

  it('falls back to the transcript when there is no terminal reply', async () => {
    const msgs = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'text', text: 'From ' }, { type: 'text', text: 'transcript' }] }];
    expect(await runTurnVia(api([{ status: 'ok' }], msgs).api)(p)).toEqual({ status: 'visible', text: 'From transcript', runId: 'r1' });
    expect(await runTurnVia(api([{ status: 'ok', terminalReply: { disposition: 'empty' } }], []).api)(p)).toEqual({ status: 'silent', runId: 'r1' });
  });

  it('reads assistant text', () => {
    expect(lastAssistantText([{ role: 'assistant', content: 'a' }, { role: 'user', content: 'b' }])).toBe('a');
    expect(lastAssistantText([{ role: 'assistant', content: [{ type: 'tool_use' }] }])).toBeUndefined();
  });
});

describe('http effects', () => {
  it('checks with a bearer token from env and validates the answer', async () => {
    process.env.T_CHECK = 'secret';
    const f = vi.fn(async () => new Response(JSON.stringify({ due: true, reason: 'r' })));
    vi.stubGlobal('fetch', f);
    expect(await httpCheck({ url: 'http://k/c', tokenEnv: 'T_CHECK' })).toEqual({ due: true, reason: 'r' });
    expect((f.mock.calls[0] as unknown[])[1]).toMatchObject({ headers: { Authorization: 'Bearer secret' } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: 1 }))));
    await expect(httpCheck({ url: 'http://k/c' })).rejects.toThrow(/due: boolean/);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })));
    await expect(httpCheck({ url: 'http://k/c' })).rejects.toThrow(/HTTP 500/);
  });

  it('delivers by POST and treats non-2xx as failure; log delivery does nothing', async () => {
    const f = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', f);
    const payload = { rule: 'r', recipient: 'jonny', text: 't', voice: true };
    await deliver({ type: 'webhook', url: 'http://relay/send' }, payload);
    expect(JSON.parse((f.mock.calls[0] as unknown as [string, { body: string }])[1].body)).toEqual(payload);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 403 })));
    await expect(deliver({ type: 'webhook', url: 'http://relay/send' }, payload)).rejects.toThrow(/HTTP 403: nope/);
    await deliver({ type: 'log' }, payload);
  });
});
