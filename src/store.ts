/**
 * State in the plugin's stateDir: an append-only JSONL log of every nudge decision that acted, and a small JSON file
 * with each session's last human activity and each rule's last evaluation.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Outcome = 'sent' | 'declined' | 'dry_run' | 'failed';

export type LogEntry = {
  at: string; // ISO
  rule: string;
  recipient: string;
  sessionKey: string;
  reason: string;
  outcome: Outcome;
  runId?: string;
  reply?: string;
  error?: string;
  forced?: boolean;
  /** Set when the person next used the session (after the nudge turn). */
  answeredAt?: string;
};

type State = {
  activity: Record<string, string>; // sessionKey -> ISO of the last human turn
  lastEval: Record<string, string>; // rule id -> ISO
};

export class Store {
  private readonly logPath: string;
  private readonly statePath: string;
  private state: State;
  private log: LogEntry[];

  constructor(dir: string, private readonly keepDays = 60) {
    mkdirSync(dir, { recursive: true });
    this.logPath = join(dir, 'nudges.jsonl');
    this.statePath = join(dir, 'state.json');
    this.state = existsSync(this.statePath)
      ? { activity: {}, lastEval: {}, ...JSON.parse(readFileSync(this.statePath, 'utf8')) }
      : { activity: {}, lastEval: {} };
    this.log = existsSync(this.logPath)
      ? readFileSync(this.logPath, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
          try {
            return [JSON.parse(l) as LogEntry];
          } catch {
            return [];
          }
        })
      : [];
  }

  private saveState(): void {
    const tmp = `${this.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state));
    renameSync(tmp, this.statePath);
  }

  private rewriteLog(): void {
    const tmp = `${this.logPath}.tmp`;
    writeFileSync(tmp, this.log.map((e) => JSON.stringify(e)).join('\n') + (this.log.length ? '\n' : ''));
    renameSync(tmp, this.logPath);
  }

  append(e: LogEntry): void {
    this.log.push(e);
    appendFileSync(this.logPath, JSON.stringify(e) + '\n');
  }

  entries(sinceMs?: number): LogEntry[] {
    return sinceMs === undefined ? [...this.log] : this.log.filter((e) => Date.parse(e.at) >= sinceMs);
  }

  lastActivity(sessionKey: string): number | undefined {
    const v = this.state.activity[sessionKey];
    return v ? Date.parse(v) : undefined;
  }

  /** A person's turn in `sessionKey`: records activity and marks the last unanswered nudge there answered. */
  noteActivity(sessionKey: string, at: Date): void {
    this.state.activity[sessionKey] = at.toISOString();
    const last = [...this.log].reverse().find((e) => e.sessionKey === sessionKey && e.outcome === 'sent');
    if (last && !last.answeredAt && Date.parse(last.at) < at.getTime() && at.getTime() - Date.parse(last.at) < 864e5) {
      last.answeredAt = at.toISOString();
      this.rewriteLog();
    }
    this.saveState();
  }

  lastEval(ruleId: string): number | undefined {
    const v = this.state.lastEval[ruleId];
    return v ? Date.parse(v) : undefined;
  }

  setLastEval(ruleId: string, at: Date): void {
    this.state.lastEval[ruleId] = at.toISOString();
    this.saveState();
  }

  /** Drop log entries older than keepDays. */
  prune(now: Date): void {
    const cut = now.getTime() - this.keepDays * 864e5;
    const before = this.log.length;
    this.log = this.log.filter((e) => Date.parse(e.at) >= cut);
    if (this.log.length !== before) this.rewriteLog();
  }
}
