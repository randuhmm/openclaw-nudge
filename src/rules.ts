/**
 * Rules file: what to nudge, when, whom, and how the reply reaches them.
 *
 * {
 *   "deliveries": { "relay-chef": { "type": "webhook", "url": "http://relay:8080/send", "tokenEnv": "RELAY_TOKEN",
 *                                   "voice": true, "extra": { "role": "chef" } } },
 *   "rules": [ { "id": "kitchen", "agentId": "family-chef", ... } ]
 * }
 */
import { readFileSync } from 'node:fs';

export type Mode = 'off' | 'dry_run' | 'on';

export type WebhookDelivery = {
  type: 'webhook';
  /** POSTed {rule, recipient, text, voice, ...extra}; a 2xx is delivered. */
  url: string;
  /** Env var holding a bearer token for the webhook (never the token itself). */
  tokenEnv?: string;
  /** Ask the receiver for a voice note instead of text. */
  voice?: boolean;
  /** Static fields merged into every body (e.g. which bot to send as). */
  extra?: Record<string, unknown>;
  timeoutMs?: number;
};
export type LogDelivery = { type: 'log' };
export type Delivery = WebhookDelivery | LogDelivery;

export type Recipient = {
  /** Human name, used in the prompt ({recipient}) and as the webhook's recipient. */
  name: string;
  /** The OpenClaw session the nudge turn runs in: the person's own conversation with the agent. */
  sessionKey: string;
  /** Key into `deliveries`. */
  delivery: string;
  /** Webhook recipient id when it differs from `name` (e.g. a relay user id). */
  address?: string;
};

export type Check = {
  /** GET this URL; expect {due: boolean, reason?: string}. No check = always due. */
  url: string;
  timeoutMs?: number;
  tokenEnv?: string;
};

export type Limits = {
  maxPerDay: number;
  /** No nudge if a person used this session within this many hours. */
  quietAfterActivityHours: number;
  maxFailuresPerDay: number;
};

export type Rule = {
  id: string;
  agentId: string;
  mode: Mode;
  /** How often the rule is evaluated: "15m", "1h", "1d". */
  every: string;
  everyMs: number;
  /** Local time window "HH:MM"-"HH:MM" in `tz` (end exclusive). */
  window?: { start: string; end: string; tz?: string };
  check?: Check;
  /** Sent as the agent turn. {recipient}, {reason}, {rule} are filled in. */
  prompt: string;
  recipients: Recipient[];
  limits: Limits;
  /** How long to wait for the agent's reply. */
  turnTimeoutMs: number;
};

export type RulesFile = { deliveries: Record<string, Delivery>; rules: Rule[] };

/** Replies meaning "nothing to say": nothing is delivered. */
export const DECLINE_TOKENS = ['NO_REPLY', 'SKIP', 'HEARTBEAT_OK'];

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ID = /^[a-z0-9][a-z0-9_-]*$/;

export function parseEvery(s: string): number {
  const m = /^(\d+)\s*(s|m|h|d)$/.exec(String(s).trim());
  if (!m) throw new Error(`every must look like 15m, 1h or 1d, not ${JSON.stringify(s)}`);
  const n = Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] as 's' | 'm' | 'h' | 'd'];
  if (n < 60_000) throw new Error('every must be at least 1m');
  return n;
}

function obj(v: unknown, where: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${where} must be an object`);
  return v as Record<string, unknown>;
}

function str(o: Record<string, unknown>, k: string, where: string, required = true): string | undefined {
  const v = o[k];
  if (v === undefined && !required) return undefined;
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${where}.${k} must be a non-empty string`);
  return v;
}

function num(o: Record<string, unknown>, k: string, dflt: number, where: string, min = 0): number {
  const v = o[k];
  if (v === undefined) return dflt;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min) throw new Error(`${where}.${k} must be a number >= ${min}`);
  return v;
}

function delivery(v: unknown, where: string): Delivery {
  const o = obj(v, where);
  if (o.type === 'log') return { type: 'log' };
  if (o.type !== 'webhook') throw new Error(`${where}.type must be webhook or log`);
  const url = str(o, 'url', where)!;
  if (!/^https?:\/\//.test(url)) throw new Error(`${where}.url must be http(s)`);
  return {
    type: 'webhook',
    url,
    tokenEnv: str(o, 'tokenEnv', where, false),
    voice: o.voice === true,
    extra: o.extra === undefined ? undefined : obj(o.extra, `${where}.extra`),
    timeoutMs: num(o, 'timeoutMs', 30_000, where, 1000),
  };
}

function rule(v: unknown, i: number, deliveries: Record<string, Delivery>): Rule {
  const where = `rules[${i}]`;
  const o = obj(v, where);
  const id = str(o, 'id', where)!;
  if (!ID.test(id)) throw new Error(`${where}.id must be lower-case letters, digits, - or _`);
  const mode = (o.mode ?? 'off') as Mode;
  if (!['off', 'dry_run', 'on'].includes(mode)) throw new Error(`${where}.mode must be off, dry_run or on`);
  const every = str(o, 'every', where)!;
  let window: Rule['window'];
  if (o.window !== undefined) {
    const w = obj(o.window, `${where}.window`);
    const start = str(w, 'start', `${where}.window`)!;
    const end = str(w, 'end', `${where}.window`)!;
    if (!HHMM.test(start) || !HHMM.test(end)) throw new Error(`${where}.window start and end must be HH:MM`);
    const tz = str(w, 'tz', `${where}.window`, false);
    if (tz) new Intl.DateTimeFormat('en-US', { timeZone: tz }); // throws on an unknown zone
    window = { start, end, tz };
  }
  let check: Check | undefined;
  if (o.check !== undefined) {
    const c = obj(o.check, `${where}.check`);
    const url = str(c, 'url', `${where}.check`)!;
    if (!/^https?:\/\//.test(url)) throw new Error(`${where}.check.url must be http(s)`);
    check = { url, timeoutMs: num(c, 'timeoutMs', 10_000, `${where}.check`, 100), tokenEnv: str(c, 'tokenEnv', `${where}.check`, false) };
  }
  if (!Array.isArray(o.recipients) || o.recipients.length === 0) throw new Error(`${where}.recipients must be a non-empty array`);
  const recipients = o.recipients.map((r, j) => {
    const rw = `${where}.recipients[${j}]`;
    const ro = obj(r, rw);
    const d = str(ro, 'delivery', rw)!;
    if (!deliveries[d]) throw new Error(`${rw}.delivery ${JSON.stringify(d)} is not in deliveries`);
    return { name: str(ro, 'name', rw)!, sessionKey: str(ro, 'sessionKey', rw)!, delivery: d, address: str(ro, 'address', rw, false) };
  });
  const lim = o.limits === undefined ? {} : obj(o.limits, `${where}.limits`);
  return {
    id,
    agentId: str(o, 'agentId', where)!,
    mode,
    every,
    everyMs: parseEvery(every),
    window,
    check,
    prompt: str(o, 'prompt', where)!,
    recipients,
    limits: {
      maxPerDay: num(lim, 'maxPerDay', 1, `${where}.limits`),
      quietAfterActivityHours: num(lim, 'quietAfterActivityHours', 24, `${where}.limits`),
      maxFailuresPerDay: num(lim, 'maxFailuresPerDay', 3, `${where}.limits`),
    },
    turnTimeoutMs: num(o, 'turnTimeoutMs', 300_000, where, 1000),
  };
}

export function validateRules(raw: unknown): RulesFile {
  const o = obj(raw, 'rules file');
  const deliveries: Record<string, Delivery> = {};
  for (const [k, v] of Object.entries(o.deliveries === undefined ? {} : obj(o.deliveries, 'deliveries'))) {
    deliveries[k] = delivery(v, `deliveries.${k}`);
  }
  if (!Array.isArray(o.rules)) throw new Error('rules must be an array');
  const rules = o.rules.map((r, i) => rule(r, i, deliveries));
  const ids = new Set<string>();
  for (const r of rules) {
    if (ids.has(r.id)) throw new Error(`duplicate rule id ${r.id}`);
    ids.add(r.id);
  }
  return { deliveries, rules };
}

/**
 * Replace `${NAME}` in every string of the rules file with that environment variable, so a tracked rules file can
 * name values that stay out of git (a chat id inside a session key, say). An unset variable is an error.
 */
export function expandEnv(raw: unknown, env: Record<string, string | undefined> = process.env): unknown {
  const missing = new Set<string>();
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      return v.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_m, name: string) => {
        const val = env[name];
        if (val === undefined || val === '') missing.add(name);
        return val ?? '';
      });
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const out = walk(raw);
  if (missing.size) throw new Error(`nudge: rules use unset environment variables: ${[...missing].join(', ')}`);
  return out;
}

export function loadRules(path: string, env: Record<string, string | undefined> = process.env): RulesFile {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`nudge: cannot read rules from ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return validateRules(expandEnv(raw, env));
}

export function renderPrompt(rule: Rule, recipient: Recipient, reason: string): string {
  return rule.prompt
    .replaceAll('{recipient}', recipient.name)
    .replaceAll('{reason}', reason)
    .replaceAll('{rule}', rule.id);
}

/** True when the agent's reply means "nothing to send". */
export function isDecline(text: string | undefined): boolean {
  const t = (text ?? '').trim().replace(/^[`*"' ]+|[`*"'. ]+$/g, '').toUpperCase();
  return t === '' || DECLINE_TOKENS.includes(t);
}
