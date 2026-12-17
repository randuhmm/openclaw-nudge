import { describe, expect, it } from 'vitest';
import { countToday, decide, inWindow, isDueForEval, localParts, recipientsInTurn } from '../src/engine.js';
import type { LogEntry } from '../src/store.js';
import { LA_11AM, rules } from './helpers.js';

const rule = () => rules().rules[0];
const entry = (p: Partial<LogEntry>): LogEntry => ({
  at: LA_11AM.toISOString(), rule: 'kitchen', recipient: 'Jonny', sessionKey: 'agent:family-chef:tg-dm-1', reason: 'x', outcome: 'sent', ...p,
});
const noActivity = () => undefined;

describe('time', () => {
  it('uses the rule zone', () => {
    expect(localParts(LA_11AM, 'America/Los_Angeles')).toEqual({ date: '2026-12-16', hm: '11:00' });
    expect(localParts(LA_11AM, 'UTC')).toEqual({ date: '2026-12-16', hm: '19:00' });
  });

  it('checks windows, including ones across midnight', () => {
    const w = { start: '10:00', end: '20:00', tz: 'America/Los_Angeles' };
    expect(inWindow(LA_11AM, w)).toBe(true);
    expect(inWindow(new Date('2026-12-16T17:59:00Z'), w)).toBe(false); // 09:59
    expect(inWindow(new Date('2026-12-17T04:00:00Z'), w)).toBe(false); // 20:00, end exclusive
    const night = { start: '22:00', end: '06:00', tz: 'UTC' };
    expect(inWindow(new Date('2026-12-16T23:30:00Z'), night)).toBe(true);
    expect(inWindow(new Date('2026-12-16T05:59:00Z'), night)).toBe(true);
    expect(inWindow(new Date('2026-12-16T12:00:00Z'), night)).toBe(false);
    expect(inWindow(LA_11AM, undefined)).toBe(true);
  });

  it('evaluates on the interval', () => {
    expect(isDueForEval(rule(), LA_11AM, undefined)).toBe(true);
    expect(isDueForEval(rule(), LA_11AM, LA_11AM.getTime() - 5 * 60_000)).toBe(false);
    expect(isDueForEval(rule(), LA_11AM, LA_11AM.getTime() - 15 * 60_000)).toBe(true);
  });
});

describe('decide', () => {
  it('acts for the first recipient when nothing happened today', () => {
    expect(decide(rule(), LA_11AM, [], noActivity)).toEqual({ act: true, recipient: rule().recipients[0] });
  });

  it('respects off and the window', () => {
    expect(decide(rules((x) => { x.rules[0].mode = 'off'; }).rules[0], LA_11AM, [], noActivity)).toEqual({ act: false, why: 'off' });
    expect(decide(rule(), new Date('2026-12-16T16:00:00Z'), [], noActivity)).toMatchObject({ act: false, why: 'outside 10:00-20:00' });
  });

  it('counts today in the rule zone; failures do not use the allowance, forced runs do', () => {
    const yesterdayLate = entry({ at: '2026-12-16T07:30:00Z' }); // 23:30 on the 15th in LA
    expect(countToday(rule(), [yesterdayLate], LA_11AM)).toEqual({ today: 0, failedToday: 0 });
    const log = [entry({ outcome: 'failed' }), entry({ forced: true }), entry({ rule: 'other' })];
    expect(countToday(rule(), log, LA_11AM)).toEqual({ today: 1, failedToday: 1 });
    expect(decide(rule(), LA_11AM, [entry({ outcome: 'declined' })], noActivity)).toMatchObject({ act: false, why: /already 1 today/ });
    expect(decide(rule(), LA_11AM, [entry({ outcome: 'dry_run' })], noActivity)).toMatchObject({ act: false });
    const fails = [1, 2, 3].map(() => entry({ outcome: 'failed' }));
    expect(decide(rule(), LA_11AM, fails, noActivity)).toMatchObject({ act: false, why: '3 failed today' });
  });

  it('takes turns and skips recently active people', () => {
    const log = [entry({ at: '2026-12-14T19:00:00Z' })]; // Jonny two days ago
    expect(recipientsInTurn(rule(), log).map((r) => r.name)).toEqual(['Lily', 'Jonny']);
    const lilyActive = (k: string) => (k.endsWith('tg-dm-2') ? LA_11AM.getTime() - 3600_000 : undefined);
    expect(decide(rule(), LA_11AM, log, lilyActive)).toMatchObject({ act: true, recipient: { name: 'Jonny' } });
    const allActive = () => LA_11AM.getTime() - 3600_000;
    expect(decide(rule(), LA_11AM, log, allActive)).toMatchObject({ act: false, why: /active in the last 24 h/ });
    expect(decide(rule(), LA_11AM, log, () => LA_11AM.getTime() - 25 * 3600_000)).toMatchObject({ act: true });
  });
});
