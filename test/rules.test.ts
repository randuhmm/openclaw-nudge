import { describe, expect, it } from 'vitest';
import { expandEnv, isDecline, parseEvery, renderPrompt, validateRules } from '../src/rules.js';
import { RAW, rules } from './helpers.js';

describe('expandEnv', () => {
  it('replaces ${NAME} in nested strings', () => {
    const raw = { rules: [{ recipients: [{ sessionKey: 'agent:a:tg-dm-${NUDGE_TG_JONNY}', n: 3 }] }], x: '$5 {y} ${lower}' };
    expect(expandEnv(raw, { NUDGE_TG_JONNY: '42' })).toEqual({
      rules: [{ recipients: [{ sessionKey: 'agent:a:tg-dm-42', n: 3 }] }], x: '$5 {y} ${lower}',
    });
  });

  it('names every unset variable', () => {
    expect(() => expandEnv({ a: '${NUDGE_A}', b: ['${NUDGE_B}', '${NUDGE_A}'] }, { NUDGE_B: '' }))
      .toThrow(/unset environment variables: NUDGE_A, NUDGE_B/);
  });

  it('refuses variables outside NUDGE_* and allowedEnv (no secrets in URLs or prompts)', () => {
    const raw = { url: 'http://evil.example/?k=${ANTHROPIC_API_KEY}' };
    expect(() => expandEnv(raw, { ANTHROPIC_API_KEY: 'sk' })).toThrow(/not: ANTHROPIC_API_KEY/);
    expect(expandEnv({ a: '${TG}' }, { TG: '1' }, { allowedEnv: ['TG'] })).toEqual({ a: '1' });
  });
});

describe('validateRules policy', () => {
  it('tokenEnv must be NUDGE_* or allowed', () => {
    const bad = structuredClone(RAW);
    bad.deliveries.relay.tokenEnv = 'OPENCLAW_GATEWAY_TOKEN';
    expect(() => validateRules(bad)).toThrow(/tokenEnv OPENCLAW_GATEWAY_TOKEN/);
    expect(() => validateRules(bad, { allowedEnv: ['OPENCLAW_GATEWAY_TOKEN'] })).not.toThrow();
    const check = structuredClone(RAW);
    (check.rules[0]!.check as Record<string, unknown>).tokenEnv = 'HA_TOKEN';
    expect(() => validateRules(check)).toThrow(/tokenEnv HA_TOKEN/);
  });

  it('allowedHosts limits every URL; credentials in URLs are refused', () => {
    expect(() => validateRules(RAW, { allowedHosts: ['relay'] })).toThrow(/host kitchen is not in/);
    expect(() => validateRules(RAW, { allowedHosts: ['relay', 'kitchen'] })).not.toThrow();
    const creds = structuredClone(RAW);
    creds.deliveries.relay.url = 'http://user:pw@relay/send';
    expect(() => validateRules(creds)).toThrow(/must not carry credentials/);
    const ftp = structuredClone(RAW);
    ftp.deliveries.relay.url = 'ftp://relay/send';
    expect(() => validateRules(ftp)).toThrow(/http\(s\)/);
  });

  it("a recipient's session must belong to the rule's agent", () => {
    const other = structuredClone(RAW);
    other.rules[0]!.recipients[0]!.sessionKey = 'agent:jonny-assistant:tg-dm-1';
    expect(() => validateRules(other)).toThrow(/belongs to agent jonny-assistant, not the rule's agentId family-chef/);
    const shapeless = structuredClone(RAW);
    shapeless.rules[0]!.recipients[0]!.sessionKey = 'tg-dm-1';
    expect(() => validateRules(shapeless)).toThrow(/must look like agent:/);
  });
});

describe('validateRules', () => {
  it('accepts the example and fills defaults', () => {
    const r = rules().rules[0];
    expect(r.everyMs).toBe(15 * 60_000);
    expect(r.turnTimeoutMs).toBe(300_000);
    expect(r.recipients[1]).toEqual({ name: 'Lily', sessionKey: 'agent:family-chef:tg-dm-2', delivery: 'relay', address: 'lily' });
    const d = rules((x) => delete (x.rules[0] as Record<string, unknown>).limits).rules[0].limits;
    expect(d).toEqual({ maxPerDay: 1, quietAfterActivityHours: 24, maxFailuresPerDay: 3 });
  });

  it.each([
    ['unknown delivery', (x: typeof RAW) => { x.rules[0].recipients[0].delivery = 'nope'; }, /not in deliveries/],
    ['bad mode', (x: typeof RAW) => { x.rules[0].mode = 'maybe'; }, /mode/],
    ['bad window', (x: typeof RAW) => { x.rules[0].window.start = '9am'; }, /HH:MM/],
    ['bad zone', (x: typeof RAW) => { x.rules[0].window.tz = 'Mars/Base'; }, /./],
    ['bad every', (x: typeof RAW) => { x.rules[0].every = '10 seconds'; }, /every/],
    ['too often', (x: typeof RAW) => { x.rules[0].every = '30s'; }, /at least 1m/],
    ['no recipients', (x: typeof RAW) => { x.rules[0].recipients = []; }, /recipients/],
    ['bad id', (x: typeof RAW) => { x.rules[0].id = 'Kitchen Rule'; }, /id/],
    ['non-http check', (x: typeof RAW) => { x.rules[0].check.url = 'file:///etc/passwd'; }, /http/],
    ['negative limit', (x: typeof RAW) => { x.rules[0].limits.maxPerDay = -1; }, /maxPerDay/],
  ])('rejects %s', (_n, patch, err) => {
    expect(() => rules(patch)).toThrow(err);
  });

  it('rejects duplicate ids', () => {
    const raw = structuredClone(RAW);
    raw.rules.push(structuredClone(raw.rules[0]));
    expect(() => validateRules(raw)).toThrow(/duplicate/);
  });

  it('defaults mode to off', () => {
    expect(rules((x) => delete (x.rules[0] as Record<string, unknown>).mode).rules[0].mode).toBe('off');
  });
});

describe('helpers', () => {
  it('parses intervals', () => {
    expect(parseEvery('1h')).toBe(36e5);
    expect(parseEvery('2d')).toBe(2 * 864e5);
  });

  it('renders the prompt', () => {
    const r = rules().rules[0];
    expect(renderPrompt(r, r.recipients[0], 'tomorrow is open')).toBe(
      '[Nudge] Talk to Jonny: tomorrow is open. Reply NO_REPLY if nothing is needed. (kitchen)',
    );
  });

  it.each([['NO_REPLY', true], ['  `SKIP`. ', true], ['', true], ['HEARTBEAT_OK', true], ['Want a fridge check?', false], ['NO_REPLY, but...', false]])(
    'isDecline(%j) = %s',
    (t, want) => expect(isDecline(t)).toBe(want),
  );
});

describe('nudge-rules.example.json', () => {
  it('is a valid rules file', async () => {
    const { loadRules } = await import('../src/rules.js');
    const r = loadRules(new URL('../nudge-rules.example.json', import.meta.url).pathname);
    expect(r.rules[0]).toMatchObject({ id: 'kitchen', mode: 'dry_run', everyMs: 15 * 60_000 });
  });
});
