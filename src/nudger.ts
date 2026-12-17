/**
 * The nudge pipeline for one rule: interval -> window and limits -> check -> agent turn in the person's session ->
 * decline or deliver -> log. Effects (check, agent turn, delivery) are injected so tests run without a gateway.
 */
import { decide, isDueForEval } from './engine.js';
import type { Check, Delivery, Recipient, Rule, RulesFile } from './rules.js';
import { isDecline, renderPrompt } from './rules.js';
import type { LogEntry, Store } from './store.js';

export type TurnResult =
  | { status: 'visible'; text: string; runId?: string }
  | { status: 'silent'; runId?: string }
  | { status: 'error'; error: string; runId?: string };

export type DeliveryPayload = {
  rule: string;
  recipient: string;
  text: string;
  voice: boolean;
  [k: string]: unknown;
};

export type Effects = {
  check: (check: Check) => Promise<{ due: boolean; reason?: string }>;
  runTurn: (p: { agentId: string; sessionKey: string; message: string; timeoutMs: number }) => Promise<TurnResult>;
  deliver: (delivery: Delivery, payload: DeliveryPayload) => Promise<void>;
  log: { info: (m: string) => void; warn: (m: string) => void };
};

export type RunOptions = {
  /** Skip the interval, window, limits and check (the reason must be given or comes from the check). */
  force?: boolean;
  /** Decide and log, but run no agent turn and deliver nothing. */
  dryRun?: boolean;
  /** Use this reason instead of calling the check (an outside event that already knows it's due). */
  reason?: string;
  /** Nudge this recipient (by name) instead of the next in turn. */
  recipient?: string;
};

export type Result =
  | { acted: false; rule: string; why: string }
  | { acted: true; rule: string; entry: LogEntry };

export class Nudger {
  /** Sessions with a nudge turn in flight: their turns are the plugin's own, not a person's. */
  readonly inFlight = new Set<string>();
  readonly lastDecision = new Map<string, { at: string; why: string }>();
  /** Runs one at a time, scheduler and HTTP API alike, so two can't pick the same recipient and both send. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private rules: RulesFile,
    private readonly store: Store,
    private readonly fx: Effects,
    private readonly now: () => Date = () => new Date(),
  ) {}

  setRules(rules: RulesFile): void {
    this.rules = rules;
  }

  getRules(): RulesFile {
    return this.rules;
  }

  private skip(rule: Rule, why: string): Result {
    this.lastDecision.set(rule.id, { at: this.now().toISOString(), why });
    return { acted: false, rule: rule.id, why };
  }

  /** One scheduler pass: every rule whose interval has passed. */
  async tick(): Promise<Result[]> {
    const out: Result[] = [];
    for (const rule of this.rules.rules) {
      if (rule.mode === 'off' || !isDueForEval(rule, this.now(), this.store.lastEval(rule.id))) continue;
      this.store.setLastEval(rule.id, this.now());
      try {
        out.push(await this.run(rule.id));
      } catch (e) {
        this.fx.log.warn(`nudge: rule ${rule.id} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return out;
  }

  run(ruleId: string, opts: RunOptions = {}): Promise<Result> {
    const next = this.queue.then(() => this.runNow(ruleId, opts));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async runNow(ruleId: string, opts: RunOptions = {}): Promise<Result> {
    const rule = this.rules.rules.find((r) => r.id === ruleId);
    if (!rule) throw new Error(`no rule ${ruleId}`);
    const now = this.now();
    const dryRun = opts.dryRun || rule.mode === 'dry_run';

    let recipient: Recipient | undefined;
    if (opts.recipient) {
      recipient = rule.recipients.find((r) => r.name.toLowerCase() === opts.recipient!.toLowerCase());
      if (!recipient) throw new Error(`rule ${rule.id} has no recipient ${opts.recipient}`);
    }
    if (!opts.force) {
      const d = decide(rule, now, this.store.entries(), (k) => this.store.lastActivity(k));
      if (!d.act) return this.skip(rule, d.why);
      recipient ??= d.recipient;
    }
    recipient ??= rule.recipients[0];

    let reason = opts.reason;
    if (reason === undefined && rule.check) {
      try {
        const c = await this.fx.check(rule.check);
        if (!c.due && !opts.force) return this.skip(rule, 'check: nothing due');
        reason = c.reason ?? (c.due ? 'due' : 'sent by hand');
      } catch (e) {
        return this.skip(rule, `check failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    reason ??= opts.force ? 'sent by hand' : 'scheduled';

    const base = {
      at: now.toISOString(),
      rule: rule.id,
      recipient: recipient.name,
      sessionKey: recipient.sessionKey,
      reason,
      ...(opts.force ? { forced: true } : {}),
    };
    const record = (e: LogEntry): Result => {
      this.store.append(e);
      this.lastDecision.set(rule.id, { at: e.at, why: e.outcome });
      this.fx.log.info(`nudge: ${rule.id} -> ${e.recipient}: ${e.outcome} (${e.reason})${e.error ? `: ${e.error}` : ''}`);
      return { acted: true, rule: rule.id, entry: e };
    };

    if (dryRun) return record({ ...base, outcome: 'dry_run' });

    this.inFlight.add(recipient.sessionKey);
    let turn: TurnResult;
    try {
      turn = await this.fx.runTurn({
        agentId: rule.agentId,
        sessionKey: recipient.sessionKey,
        message: renderPrompt(rule, recipient, reason),
        timeoutMs: rule.turnTimeoutMs,
      });
    } catch (e) {
      turn = { status: 'error', error: e instanceof Error ? e.message : String(e) };
    } finally {
      this.inFlight.delete(recipient.sessionKey);
    }
    if (turn.status === 'error') return record({ ...base, outcome: 'failed', runId: turn.runId, error: turn.error });
    if (turn.status === 'silent' || isDecline(turn.text)) {
      return record({ ...base, outcome: 'declined', runId: turn.runId });
    }

    const delivery = this.rules.deliveries[recipient.delivery];
    try {
      await this.fx.deliver(delivery, {
        ...(delivery.type === 'webhook' ? delivery.extra : {}),
        rule: rule.id,
        recipient: recipient.address ?? recipient.name,
        text: turn.text,
        voice: delivery.type === 'webhook' && !!delivery.voice,
      });
    } catch (e) {
      return record({ ...base, outcome: 'failed', runId: turn.runId, reply: turn.text, error: `delivery: ${e instanceof Error ? e.message : String(e)}` });
    }
    return record({ ...base, outcome: 'sent', runId: turn.runId, reply: turn.text });
  }

  /** Before-run hook: a person's turn in a session (not ours, not a scheduled job). */
  noteTurn(sessionKey: string | undefined, meta: { jobId?: string; trigger?: string }): void {
    if (!sessionKey || this.inFlight.has(sessionKey)) return;
    if (meta.jobId || /cron|heartbeat|hook|subagent|system/i.test(meta.trigger ?? '')) return;
    if (!this.rules.rules.some((r) => r.recipients.some((x) => x.sessionKey === sessionKey))) return;
    this.store.noteActivity(sessionKey, this.now());
  }
}
