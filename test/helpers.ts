import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { Effects, TurnResult } from '../src/nudger.js';
import { validateRules } from '../src/rules.js';
import { Store } from '../src/store.js';

export const RAW = {
  deliveries: {
    relay: { type: 'webhook', url: 'http://relay:8080/send', tokenEnv: 'NUDGE_RELAY_TOKEN', voice: true, extra: { role: 'chef' } },
    quiet: { type: 'log' },
  },
  rules: [
    {
      id: 'kitchen',
      agentId: 'family-chef',
      mode: 'on',
      every: '15m',
      window: { start: '10:00', end: '20:00', tz: 'America/Los_Angeles' },
      check: { url: 'http://kitchen:8771/nudge-check' },
      prompt: '[Nudge] Talk to {recipient}: {reason}. Reply NO_REPLY if nothing is needed. ({rule})',
      recipients: [
        { name: 'Jonny', sessionKey: 'agent:family-chef:tg-dm-1', delivery: 'relay', address: 'jonny' },
        { name: 'Lily', sessionKey: 'agent:family-chef:tg-dm-2', delivery: 'relay', address: 'lily' },
      ],
      limits: { maxPerDay: 1, quietAfterActivityHours: 24, maxFailuresPerDay: 3 },
    },
  ],
};

export const rules = (patch: (r: typeof RAW) => void = () => {}) => {
  const raw = structuredClone(RAW);
  patch(raw);
  return validateRules(raw);
};

/** 2026-12-16 11:00 in Los Angeles (19:00 UTC). */
export const LA_11AM = new Date('2026-12-16T19:00:00Z');

export function store(): Store {
  return new Store(mkdtempSync(join(tmpdir(), 'nudge-')));
}

export function effects(turn: TurnResult | (() => Promise<TurnResult>) = { status: 'visible', text: 'Fridge check?', runId: 'r1' }) {
  const fx = {
    check: vi.fn<Effects['check']>(async () => ({ due: true, reason: 'no fridge check in 4 days' })),
    runTurn: vi.fn<Effects['runTurn']>(typeof turn === 'function' ? turn : async () => turn),
    deliver: vi.fn<Effects['deliver']>(async () => {}),
    log: { info: vi.fn(), warn: vi.fn() },
  };
  return fx satisfies Effects;
}
