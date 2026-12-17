// src/index.ts
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { statSync } from "fs";
import { join as join2 } from "path";

// src/gateway.ts
function bearer(envName) {
  const t = envName ? process.env[envName] : void 0;
  return t ? { Authorization: `Bearer ${t}` } : {};
}
async function httpCheck(check) {
  const r = await fetch(check.url, { headers: bearer(check.tokenEnv), signal: AbortSignal.timeout(check.timeoutMs ?? 1e4) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const body2 = await r.json();
  if (typeof body2.due !== "boolean") throw new Error("check must return {due: boolean, reason?: string}");
  return { due: body2.due, reason: typeof body2.reason === "string" ? body2.reason : void 0 };
}
async function deliver(d, payload) {
  if (d.type === "log") return;
  const r = await fetch(d.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...bearer(d.tokenEnv) },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(d.timeoutMs ?? 3e4)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
}
function lastAssistantText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      const t = m.content.map((p) => p && typeof p === "object" && p.type === "text" ? p.text ?? "" : "").join("").trim();
      if (t) return t;
    }
  }
  return void 0;
}
function runTurnVia(api) {
  return async (p) => {
    const sub = api.runtime.subagent;
    const { runId } = await sub.run({ sessionKey: p.sessionKey, message: p.message, deliver: false });
    const deadline = Date.now() + p.timeoutMs;
    for (; ; ) {
      const w = await sub.waitForRun({ runId, timeoutMs: Math.min(3e4, Math.max(1e3, deadline - Date.now())) });
      if (w.status === "pending" && Date.now() < deadline) continue;
      if (w.status === "timeout" || w.status === "pending") return { status: "error", error: "agent turn timed out", runId };
      if (w.status === "error") return { status: "error", error: w.error ?? "agent turn failed", runId };
      const tr = w.terminalReply;
      if (tr?.disposition === "visible") return { status: "visible", text: tr.text, runId };
      if (tr?.disposition === "silent") return { status: "silent", runId };
      const { messages } = await sub.getSessionMessages({ sessionKey: p.sessionKey, limit: 5 });
      const text = lastAssistantText(messages);
      return text ? { status: "visible", text, runId } : { status: "silent", runId };
    }
  };
}
function gatewayEffects(api) {
  return {
    check: httpCheck,
    runTurn: runTurnVia(api),
    deliver,
    log: { info: (m) => api.logger.info(m), warn: (m) => api.logger.warn(m) }
  };
}

// src/http.ts
function send(res, status, body2) {
  res.statusCode = status;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body2));
}
async function body(req) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    n += b.byteLength;
    if (n > 64 * 1024) throw new Error("payload too large");
    chunks.push(b);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  const v = raw ? JSON.parse(raw) : {};
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("body must be a JSON object");
  return v;
}
function makeHandler(base, get) {
  return async (req, res) => {
    const [path, query = ""] = (req.url ?? "").split("?");
    if (!path.startsWith(base)) return false;
    const sub = path.slice(base.length);
    const method = (req.method ?? "GET").toUpperCase();
    const st = get();
    if (!st) {
      send(res, 503, { error: "nudge service not started" });
      return true;
    }
    const { nudger, store } = st;
    if (sub === "status" && method === "GET") {
      send(res, 200, {
        rules: nudger.getRules().rules.map((r) => ({
          id: r.id,
          agentId: r.agentId,
          mode: r.mode,
          every: r.every,
          window: r.window,
          recipients: r.recipients.map((x) => x.name),
          last: nudger.lastDecision.get(r.id) ?? null
        }))
      });
      return true;
    }
    if (sub === "log" && method === "GET") {
      const days = Number(new URLSearchParams(query).get("days") ?? 14);
      send(res, 200, { entries: store.entries(Date.now() - (Number.isFinite(days) ? days : 14) * 864e5).reverse() });
      return true;
    }
    if (sub === "run" && method === "POST") {
      let b;
      try {
        b = await body(req);
      } catch (e) {
        send(res, 400, { error: e instanceof Error ? e.message : String(e) });
        return true;
      }
      if (typeof b.rule !== "string") {
        send(res, 400, { error: "rule is required" });
        return true;
      }
      try {
        const r = await nudger.run(b.rule, {
          force: b.force === true,
          dryRun: b.dryRun === true,
          reason: typeof b.reason === "string" ? b.reason : void 0,
          recipient: typeof b.recipient === "string" ? b.recipient : void 0
        });
        send(res, 200, r);
      } catch (e) {
        send(res, 404, { error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }
    send(res, 404, { error: "not found" });
    return true;
  };
}
function registerHttp(api, base, get) {
  api.registerHttpRoute({
    path: base,
    match: "prefix",
    auth: "gateway",
    gatewayRuntimeScopeSurface: "trusted-operator",
    handler: makeHandler(base, get)
  });
}

// src/engine.ts
function localParts(now, tz) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}
function inWindow(now, w) {
  if (!w) return true;
  const { hm } = localParts(now, w.tz);
  return w.start <= w.end ? hm >= w.start && hm < w.end : hm >= w.start || hm < w.end;
}
function countToday(rule2, log, now) {
  const today = localParts(now, rule2.window?.tz).date;
  let n = 0;
  let failed = 0;
  for (const e of log) {
    if (e.rule !== rule2.id || localParts(new Date(e.at), rule2.window?.tz).date !== today) continue;
    if (e.outcome === "failed") failed++;
    else n++;
  }
  return { today: n, failedToday: failed };
}
function recipientsInTurn(rule2, log) {
  const last = /* @__PURE__ */ new Map();
  for (const e of log) if (e.rule === rule2.id && e.outcome !== "failed") last.set(e.recipient, e.at);
  return [...rule2.recipients].sort((a, b) => (last.get(a.name) ?? "").localeCompare(last.get(b.name) ?? ""));
}
function decide(rule2, now, log, lastActivity) {
  if (rule2.mode === "off") return { act: false, why: "off" };
  if (!inWindow(now, rule2.window)) return { act: false, why: `outside ${rule2.window.start}-${rule2.window.end}` };
  const c = countToday(rule2, log, now);
  if (c.today >= rule2.limits.maxPerDay) return { act: false, why: `already ${c.today} today (maxPerDay ${rule2.limits.maxPerDay})` };
  if (c.failedToday >= rule2.limits.maxFailuresPerDay) return { act: false, why: `${c.failedToday} failed today` };
  const quietMs = rule2.limits.quietAfterActivityHours * 36e5;
  for (const r of recipientsInTurn(rule2, log)) {
    const a = lastActivity(r.sessionKey);
    if (a === void 0 || now.getTime() - a >= quietMs) return { act: true, recipient: r };
  }
  return { act: false, why: `every recipient was active in the last ${rule2.limits.quietAfterActivityHours} h` };
}
function isDueForEval(rule2, now, lastEval) {
  return lastEval === void 0 || now.getTime() - lastEval >= rule2.everyMs - 5e3;
}

// src/rules.ts
import { readFileSync } from "fs";
var DECLINE_TOKENS = ["NO_REPLY", "SKIP", "HEARTBEAT_OK"];
var ENV_PREFIX = "NUDGE_";
function envAllowed(name, policy) {
  return name.startsWith(ENV_PREFIX) || (policy.allowedEnv ?? []).includes(name);
}
function checkUrl(url, where, policy) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`${where} is not a URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`${where} must be http(s)`);
  if (u.username || u.password) throw new Error(`${where} must not carry credentials (use tokenEnv)`);
  const hosts = policy.allowedHosts ?? [];
  if (hosts.length && !hosts.includes(u.hostname)) {
    throw new Error(`${where} host ${u.hostname} is not in the plugin's allowedHosts`);
  }
  return url;
}
function tokenEnvOf(o, where, policy) {
  const name = str(o, "tokenEnv", where, false);
  if (name !== void 0 && !envAllowed(name, policy)) {
    throw new Error(`${where}.tokenEnv ${name} must start with ${ENV_PREFIX} or be in the plugin's allowedEnv`);
  }
  return name;
}
var HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
var ID = /^[a-z0-9][a-z0-9_-]*$/;
function parseEvery(s) {
  const m = /^(\d+)\s*(s|m|h|d)$/.exec(String(s).trim());
  if (!m) throw new Error(`every must look like 15m, 1h or 1d, not ${JSON.stringify(s)}`);
  const n = Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2]];
  if (n < 6e4) throw new Error("every must be at least 1m");
  return n;
}
function obj(v, where) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} must be an object`);
  return v;
}
function str(o, k, where, required = true) {
  const v = o[k];
  if (v === void 0 && !required) return void 0;
  if (typeof v !== "string" || !v.trim()) throw new Error(`${where}.${k} must be a non-empty string`);
  return v;
}
function num(o, k, dflt, where, min = 0) {
  const v = o[k];
  if (v === void 0) return dflt;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min) throw new Error(`${where}.${k} must be a number >= ${min}`);
  return v;
}
function delivery(v, where, policy) {
  const o = obj(v, where);
  if (o.type === "log") return { type: "log" };
  if (o.type !== "webhook") throw new Error(`${where}.type must be webhook or log`);
  const url = checkUrl(str(o, "url", where), `${where}.url`, policy);
  return {
    type: "webhook",
    url,
    tokenEnv: tokenEnvOf(o, where, policy),
    voice: o.voice === true,
    extra: o.extra === void 0 ? void 0 : obj(o.extra, `${where}.extra`),
    timeoutMs: num(o, "timeoutMs", 3e4, where, 1e3)
  };
}
function rule(v, i, deliveries, policy) {
  const where = `rules[${i}]`;
  const o = obj(v, where);
  const id = str(o, "id", where);
  if (!ID.test(id)) throw new Error(`${where}.id must be lower-case letters, digits, - or _`);
  const mode = o.mode ?? "off";
  if (!["off", "dry_run", "on"].includes(mode)) throw new Error(`${where}.mode must be off, dry_run or on`);
  const every = str(o, "every", where);
  let window;
  if (o.window !== void 0) {
    const w = obj(o.window, `${where}.window`);
    const start = str(w, "start", `${where}.window`);
    const end = str(w, "end", `${where}.window`);
    if (!HHMM.test(start) || !HHMM.test(end)) throw new Error(`${where}.window start and end must be HH:MM`);
    const tz = str(w, "tz", `${where}.window`, false);
    if (tz) new Intl.DateTimeFormat("en-US", { timeZone: tz });
    window = { start, end, tz };
  }
  let check;
  if (o.check !== void 0) {
    const c = obj(o.check, `${where}.check`);
    const url = checkUrl(str(c, "url", `${where}.check`), `${where}.check.url`, policy);
    check = { url, timeoutMs: num(c, "timeoutMs", 1e4, `${where}.check`, 100), tokenEnv: tokenEnvOf(c, `${where}.check`, policy) };
  }
  if (!Array.isArray(o.recipients) || o.recipients.length === 0) throw new Error(`${where}.recipients must be a non-empty array`);
  const recipients = o.recipients.map((r, j) => {
    const rw = `${where}.recipients[${j}]`;
    const ro = obj(r, rw);
    const d = str(ro, "delivery", rw);
    if (!deliveries[d]) throw new Error(`${rw}.delivery ${JSON.stringify(d)} is not in deliveries`);
    return { name: str(ro, "name", rw), sessionKey: str(ro, "sessionKey", rw), delivery: d, address: str(ro, "address", rw, false) };
  });
  const agentId = str(o, "agentId", where);
  for (const [j, r] of recipients.entries()) {
    const m = /^agent:([^:]+):/.exec(r.sessionKey);
    if (!m) throw new Error(`${where}.recipients[${j}].sessionKey must look like agent:<agentId>:...`);
    if (m[1] !== agentId) {
      throw new Error(`${where}.recipients[${j}].sessionKey belongs to agent ${m[1]}, not the rule's agentId ${agentId}`);
    }
  }
  const lim = o.limits === void 0 ? {} : obj(o.limits, `${where}.limits`);
  return {
    id,
    agentId,
    mode,
    every,
    everyMs: parseEvery(every),
    window,
    check,
    prompt: str(o, "prompt", where),
    recipients,
    limits: {
      maxPerDay: num(lim, "maxPerDay", 1, `${where}.limits`),
      quietAfterActivityHours: num(lim, "quietAfterActivityHours", 24, `${where}.limits`),
      maxFailuresPerDay: num(lim, "maxFailuresPerDay", 3, `${where}.limits`)
    },
    turnTimeoutMs: num(o, "turnTimeoutMs", 3e5, where, 1e3)
  };
}
function validateRules(raw, policy = {}) {
  const o = obj(raw, "rules file");
  const deliveries = /* @__PURE__ */ Object.create(null);
  for (const [k, v] of Object.entries(o.deliveries === void 0 ? {} : obj(o.deliveries, "deliveries"))) {
    deliveries[k] = delivery(v, `deliveries.${k}`, policy);
  }
  if (!Array.isArray(o.rules)) throw new Error("rules must be an array");
  const rules = o.rules.map((r, i) => rule(r, i, deliveries, policy));
  const ids = /* @__PURE__ */ new Set();
  for (const r of rules) {
    if (ids.has(r.id)) throw new Error(`duplicate rule id ${r.id}`);
    ids.add(r.id);
  }
  return { deliveries, rules };
}
function expandEnv(raw, env = process.env, policy = {}) {
  const missing = /* @__PURE__ */ new Set();
  const forbidden = /* @__PURE__ */ new Set();
  const walk = (v) => {
    if (typeof v === "string") {
      return v.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_m, name) => {
        if (!envAllowed(name, policy)) {
          forbidden.add(name);
          return "";
        }
        const val = env[name];
        if (val === void 0 || val === "") missing.add(name);
        return val ?? "";
      });
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const out = walk(raw);
  if (forbidden.size) {
    throw new Error(`nudge: rules may only use environment variables starting with ${ENV_PREFIX} or listed in allowedEnv, not: ${[...forbidden].join(", ")}`);
  }
  if (missing.size) throw new Error(`nudge: rules use unset environment variables: ${[...missing].join(", ")}`);
  return out;
}
function loadRules(path, env = process.env, policy = {}) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`nudge: cannot read rules from ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return validateRules(expandEnv(raw, env, policy), policy);
}
function cleanReason(reason) {
  const one = reason.replace(/\s+/g, " ").trim();
  return [...one].filter((ch) => /[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]/u.test(ch)).join("").slice(0, 300) || "no reason given";
}
function renderPrompt(rule2, recipient, reason) {
  reason = cleanReason(reason);
  return rule2.prompt.replaceAll("{recipient}", recipient.name).replaceAll("{reason}", reason).replaceAll("{rule}", rule2.id);
}
function isDecline(text) {
  const t = (text ?? "").trim().replace(/^[`*"' ]+|[`*"'. ]+$/g, "").toUpperCase();
  return t === "" || DECLINE_TOKENS.includes(t);
}

// src/nudger.ts
var Nudger = class {
  constructor(rules, store, fx, now = () => /* @__PURE__ */ new Date()) {
    this.rules = rules;
    this.store = store;
    this.fx = fx;
    this.now = now;
  }
  rules;
  store;
  fx;
  now;
  /** Sessions with a nudge turn in flight: their turns are the plugin's own, not a person's. */
  inFlight = /* @__PURE__ */ new Set();
  lastDecision = /* @__PURE__ */ new Map();
  /** Runs one at a time, scheduler and HTTP API alike, so two can't pick the same recipient and both send. */
  queue = Promise.resolve();
  setRules(rules) {
    this.rules = rules;
  }
  getRules() {
    return this.rules;
  }
  skip(rule2, why) {
    this.lastDecision.set(rule2.id, { at: this.now().toISOString(), why });
    return { acted: false, rule: rule2.id, why };
  }
  /** One scheduler pass: every rule whose interval has passed. */
  async tick() {
    const out = [];
    for (const rule2 of this.rules.rules) {
      if (rule2.mode === "off" || !isDueForEval(rule2, this.now(), this.store.lastEval(rule2.id))) continue;
      this.store.setLastEval(rule2.id, this.now());
      try {
        out.push(await this.run(rule2.id));
      } catch (e) {
        this.fx.log.warn(`nudge: rule ${rule2.id} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return out;
  }
  run(ruleId, opts = {}) {
    const next = this.queue.then(() => this.runNow(ruleId, opts));
    this.queue = next.catch(() => void 0);
    return next;
  }
  async runNow(ruleId, opts = {}) {
    const rule2 = this.rules.rules.find((r) => r.id === ruleId);
    if (!rule2) throw new Error(`no rule ${ruleId}`);
    const now = this.now();
    const dryRun = opts.dryRun || rule2.mode === "dry_run";
    let recipient;
    if (opts.recipient) {
      recipient = rule2.recipients.find((r) => r.name.toLowerCase() === opts.recipient.toLowerCase());
      if (!recipient) throw new Error(`rule ${rule2.id} has no recipient ${opts.recipient}`);
    }
    if (!opts.force) {
      const d = decide(rule2, now, this.store.entries(), (k) => this.store.lastActivity(k));
      if (!d.act) return this.skip(rule2, d.why);
      recipient ??= d.recipient;
    }
    recipient ??= rule2.recipients[0];
    let reason = opts.reason;
    if (reason === void 0 && rule2.check) {
      try {
        const c = await this.fx.check(rule2.check);
        if (!c.due && !opts.force) return this.skip(rule2, "check: nothing due");
        reason = c.reason ?? (c.due ? "due" : "sent by hand");
      } catch (e) {
        return this.skip(rule2, `check failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    reason ??= opts.force ? "sent by hand" : "scheduled";
    const base = {
      at: now.toISOString(),
      rule: rule2.id,
      recipient: recipient.name,
      sessionKey: recipient.sessionKey,
      reason,
      ...opts.force ? { forced: true } : {}
    };
    const record = (e) => {
      this.store.append(e);
      this.lastDecision.set(rule2.id, { at: e.at, why: e.outcome });
      this.fx.log.info(`nudge: ${rule2.id} -> ${e.recipient}: ${e.outcome} (${e.reason})${e.error ? `: ${e.error}` : ""}`);
      return { acted: true, rule: rule2.id, entry: e };
    };
    if (dryRun) return record({ ...base, outcome: "dry_run" });
    this.inFlight.add(recipient.sessionKey);
    let turn;
    try {
      turn = await this.fx.runTurn({
        agentId: rule2.agentId,
        sessionKey: recipient.sessionKey,
        message: renderPrompt(rule2, recipient, reason),
        timeoutMs: rule2.turnTimeoutMs
      });
    } catch (e) {
      turn = { status: "error", error: e instanceof Error ? e.message : String(e) };
    } finally {
      this.inFlight.delete(recipient.sessionKey);
    }
    if (turn.status === "error") return record({ ...base, outcome: "failed", runId: turn.runId, error: turn.error });
    if (turn.status === "silent" || isDecline(turn.text)) {
      return record({ ...base, outcome: "declined", runId: turn.runId });
    }
    const delivery2 = this.rules.deliveries[recipient.delivery];
    try {
      await this.fx.deliver(delivery2, {
        ...delivery2.type === "webhook" ? delivery2.extra : {},
        rule: rule2.id,
        recipient: recipient.address ?? recipient.name,
        text: turn.text,
        voice: delivery2.type === "webhook" && !!delivery2.voice
      });
    } catch (e) {
      return record({ ...base, outcome: "failed", runId: turn.runId, reply: turn.text, error: `delivery: ${e instanceof Error ? e.message : String(e)}` });
    }
    return record({ ...base, outcome: "sent", runId: turn.runId, reply: turn.text });
  }
  /** Before-run hook: a person's turn in a session (not ours, not a scheduled job). */
  noteTurn(sessionKey, meta) {
    if (!sessionKey || this.inFlight.has(sessionKey)) return;
    if (meta.jobId || /cron|heartbeat|hook|subagent|system/i.test(meta.trigger ?? "")) return;
    if (!this.rules.rules.some((r) => r.recipients.some((x) => x.sessionKey === sessionKey))) return;
    this.store.noteActivity(sessionKey, this.now());
  }
};

// src/store.ts
import { appendFileSync, existsSync, mkdirSync, readFileSync as readFileSync2, renameSync, writeFileSync } from "fs";
import { join } from "path";
var Store = class {
  constructor(dir, keepDays = 60) {
    this.keepDays = keepDays;
    mkdirSync(dir, { recursive: true });
    this.logPath = join(dir, "nudges.jsonl");
    this.statePath = join(dir, "state.json");
    this.state = existsSync(this.statePath) ? { activity: {}, lastEval: {}, ...JSON.parse(readFileSync2(this.statePath, "utf8")) } : { activity: {}, lastEval: {} };
    this.log = existsSync(this.logPath) ? readFileSync2(this.logPath, "utf8").split("\n").filter(Boolean).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    }) : [];
  }
  keepDays;
  logPath;
  statePath;
  state;
  log;
  saveState() {
    const tmp = `${this.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state));
    renameSync(tmp, this.statePath);
  }
  rewriteLog() {
    const tmp = `${this.logPath}.tmp`;
    writeFileSync(tmp, this.log.map((e) => JSON.stringify(e)).join("\n") + (this.log.length ? "\n" : ""));
    renameSync(tmp, this.logPath);
  }
  append(e) {
    this.log.push(e);
    appendFileSync(this.logPath, JSON.stringify(e) + "\n");
  }
  entries(sinceMs) {
    return sinceMs === void 0 ? [...this.log] : this.log.filter((e) => Date.parse(e.at) >= sinceMs);
  }
  lastActivity(sessionKey) {
    const v = this.state.activity[sessionKey];
    return v ? Date.parse(v) : void 0;
  }
  /** A person's turn in `sessionKey`: records activity and marks the last unanswered nudge there answered. */
  noteActivity(sessionKey, at) {
    this.state.activity[sessionKey] = at.toISOString();
    const last = [...this.log].reverse().find((e) => e.sessionKey === sessionKey && e.outcome === "sent");
    if (last && !last.answeredAt && Date.parse(last.at) < at.getTime() && at.getTime() - Date.parse(last.at) < 864e5) {
      last.answeredAt = at.toISOString();
      this.rewriteLog();
    }
    this.saveState();
  }
  lastEval(ruleId) {
    const v = this.state.lastEval[ruleId];
    return v ? Date.parse(v) : void 0;
  }
  setLastEval(ruleId, at) {
    this.state.lastEval[ruleId] = at.toISOString();
    this.saveState();
  }
  /** Drop log entries older than keepDays. */
  prune(now) {
    const cut = now.getTime() - this.keepDays * 864e5;
    const before = this.log.length;
    this.log = this.log.filter((e) => Date.parse(e.at) >= cut);
    if (this.log.length !== before) this.rewriteLog();
  }
};

// src/index.ts
var TICK_MS = 6e4;
var KEY = /* @__PURE__ */ Symbol.for("@randuhmm/openclaw-nudge");
var g = globalThis;
var shared = g[KEY] ??= { seenRuns: /* @__PURE__ */ new Set() };
var index_default = definePluginEntry({
  id: "nudge",
  name: "Nudge",
  description: "Scheduled, rate-limited agent check-ins delivered to a person (text or voice)",
  register(api) {
    const cfg = api.pluginConfig ?? {};
    const policy = { allowedEnv: cfg.allowedEnv, allowedHosts: cfg.allowedHosts };
    const rulesPath = cfg.rulesPath ?? join2(api.rootDir, "nudge-rules.json");
    const base = (cfg.httpPath ?? "/nudge/").replace(/\/?$/, "/");
    let rules = loadRules(rulesPath, process.env, policy);
    let rulesMtime = statSync(rulesPath).mtimeMs;
    api.logger.info(`nudge: ${rules.rules.length} rule(s) from ${rulesPath} (${rules.rules.map((r) => `${r.id}:${r.mode}`).join(", ")})`);
    const reloadIfChanged = () => {
      const m = statSync(rulesPath).mtimeMs;
      if (m === rulesMtime) return;
      try {
        rules = loadRules(rulesPath, process.env, policy);
        rulesMtime = m;
        shared.live?.nudger.setRules(rules);
        api.logger.info(`nudge: reloaded ${rules.rules.length} rule(s)`);
      } catch (e) {
        api.logger.warn(`nudge: kept the previous rules; ${e instanceof Error ? e.message : String(e)}`);
        rulesMtime = m;
      }
    };
    api.registerService({
      id: "nudge-scheduler",
      start(ctx) {
        if (shared.timer) clearInterval(shared.timer);
        const store = new Store(join2(ctx.stateDir, "nudge"));
        const live = { store, nudger: new Nudger(rules, store, gatewayEffects(api)) };
        shared.live = live;
        let busy = false;
        const timer = setInterval(async () => {
          if (busy) return;
          busy = true;
          try {
            reloadIfChanged();
            store.prune(/* @__PURE__ */ new Date());
            await live.nudger.tick();
          } catch (e) {
            api.logger.warn(`nudge: tick failed: ${e instanceof Error ? e.message : String(e)}`);
          } finally {
            busy = false;
          }
        }, TICK_MS);
        timer.unref?.();
        shared.timer = timer;
      },
      stop() {
        if (shared.timer) clearInterval(shared.timer);
        shared.timer = void 0;
        shared.live = void 0;
      }
    });
    api.on("model_call_started", async (_event, ctx) => {
      const seen = shared.seenRuns;
      if (ctx.runId) {
        if (seen.has(ctx.runId)) return;
        seen.add(ctx.runId);
        if (seen.size > 500) seen.delete(seen.values().next().value);
      }
      api.logger.debug?.(`nudge: run ${ctx.runId} in ${ctx.sessionKey} (trigger ${ctx.trigger ?? "-"})`);
      shared.live?.nudger.noteTurn(ctx.sessionKey, { jobId: ctx.jobId, trigger: ctx.trigger });
    });
    registerHttp(api, base, () => shared.live);
  }
});
export {
  index_default as default
};
