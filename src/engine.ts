/** Pure decisions: time windows, limits and who's next. No I/O, so it is tested with a fake clock. */
import type { Recipient, Rule } from './rules.js';
import type { LogEntry } from './store.js';

/** Local date and time in `tz` (or the process zone). */
export function localParts(now: Date, tz?: string): { date: string; hm: string } {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}

/** start <= now < end; a window that wraps midnight (22:00-06:00) works too. */
export function inWindow(now: Date, w?: Rule['window']): boolean {
  if (!w) return true;
  const { hm } = localParts(now, w.tz);
  return w.start <= w.end ? hm >= w.start && hm < w.end : hm >= w.start || hm < w.end;
}

export type Decision =
  | { act: true; recipient: Recipient }
  | { act: false; why: string };

export type Counts = { today: number; failedToday: number };

/** Today's acted nudges for a rule, in the rule's time zone. Failures don't use up the day's allowance; forced runs
 * do (since 0.2.0), so a forced nudge can't be followed by a scheduled one the same day beyond maxPerDay. */
export function countToday(rule: Rule, log: LogEntry[], now: Date): Counts {
  const today = localParts(now, rule.window?.tz).date;
  let n = 0;
  let failed = 0;
  for (const e of log) {
    if (e.rule !== rule.id || localParts(new Date(e.at), rule.window?.tz).date !== today) continue;
    if (e.outcome === 'failed') failed++;
    else n++;
  }
  return { today: n, failedToday: failed };
}

/** Recipients in turn: the one this rule reached longest ago (never first). */
export function recipientsInTurn(rule: Rule, log: LogEntry[]): Recipient[] {
  const last = new Map<string, string>();
  for (const e of log) if (e.rule === rule.id && e.outcome !== 'failed') last.set(e.recipient, e.at);
  return [...rule.recipients].sort((a, b) => (last.get(a.name) ?? '').localeCompare(last.get(b.name) ?? ''));
}

/**
 * Whether the rule may nudge now, before its check and the agent run. `lastActivity` gives a session's last human
 * turn (ms). The first recipient in turn whose session hasn't been active within the quiet period is chosen.
 */
export function decide(
  rule: Rule,
  now: Date,
  log: LogEntry[],
  lastActivity: (sessionKey: string) => number | undefined,
): Decision {
  if (rule.mode === 'off') return { act: false, why: 'off' };
  if (!inWindow(now, rule.window)) return { act: false, why: `outside ${rule.window!.start}-${rule.window!.end}` };
  const c = countToday(rule, log, now);
  if (c.today >= rule.limits.maxPerDay) return { act: false, why: `already ${c.today} today (maxPerDay ${rule.limits.maxPerDay})` };
  if (c.failedToday >= rule.limits.maxFailuresPerDay) return { act: false, why: `${c.failedToday} failed today` };
  const quietMs = rule.limits.quietAfterActivityHours * 36e5;
  for (const r of recipientsInTurn(rule, log)) {
    const a = lastActivity(r.sessionKey);
    if (a === undefined || now.getTime() - a >= quietMs) return { act: true, recipient: r };
  }
  return { act: false, why: `every recipient was active in the last ${rule.limits.quietAfterActivityHours} h` };
}

/** Whether a rule's interval has passed since it was last evaluated. */
export function isDueForEval(rule: Rule, now: Date, lastEval?: number): boolean {
  return lastEval === undefined || now.getTime() - lastEval >= rule.everyMs - 5_000;
}
