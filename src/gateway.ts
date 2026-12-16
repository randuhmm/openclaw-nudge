/** The real effects: HTTP checks, agent turns through the plugin runtime, webhook delivery. */
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';
import type { Check, Delivery } from './rules.js';
import type { DeliveryPayload, Effects, TurnResult } from './nudger.js';

function bearer(envName?: string): Record<string, string> {
  const t = envName ? process.env[envName] : undefined;
  return t ? { Authorization: `Bearer ${t}` } : {};
}

export async function httpCheck(check: Check): Promise<{ due: boolean; reason?: string }> {
  const r = await fetch(check.url, { headers: bearer(check.tokenEnv), signal: AbortSignal.timeout(check.timeoutMs ?? 10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const body = (await r.json()) as { due?: unknown; reason?: unknown };
  if (typeof body.due !== 'boolean') throw new Error('check must return {due: boolean, reason?: string}');
  return { due: body.due, reason: typeof body.reason === 'string' ? body.reason : undefined };
}

export async function deliver(d: Delivery, payload: DeliveryPayload): Promise<void> {
  if (d.type === 'log') return;
  const r = await fetch(d.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...bearer(d.tokenEnv) },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(d.timeoutMs ?? 30_000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

/** Text of the last assistant message in a transcript slice (fallback when the run has no terminal reply). */
export function lastAssistantText(messages: unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown };
    if (m?.role !== 'assistant') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      const t = m.content
        .map((p) => (p && typeof p === 'object' && (p as { type?: string }).type === 'text' ? (p as { text?: string }).text ?? '' : ''))
        .join('')
        .trim();
      if (t) return t;
    }
  }
  return undefined;
}

export function runTurnVia(api: OpenClawPluginApi) {
  return async (p: { agentId: string; sessionKey: string; message: string; timeoutMs: number }): Promise<TurnResult> => {
    const sub = api.runtime.subagent;
    const { runId } = await sub.run({ sessionKey: p.sessionKey, message: p.message, deliver: false });
    const deadline = Date.now() + p.timeoutMs;
    for (;;) {
      const w = await sub.waitForRun({ runId, timeoutMs: Math.min(30_000, Math.max(1_000, deadline - Date.now())) });
      if (w.status === 'pending' && Date.now() < deadline) continue;
      if (w.status === 'timeout' || w.status === 'pending') return { status: 'error', error: 'agent turn timed out', runId };
      if (w.status === 'error') return { status: 'error', error: w.error ?? 'agent turn failed', runId };
      const tr = w.terminalReply;
      if (tr?.disposition === 'visible') return { status: 'visible', text: tr.text, runId };
      if (tr?.disposition === 'silent') return { status: 'silent', runId };
      // No terminal snapshot (or "empty"): read the session's last assistant message.
      const { messages } = await sub.getSessionMessages({ sessionKey: p.sessionKey, limit: 5 });
      const text = lastAssistantText(messages);
      return text ? { status: 'visible', text, runId } : { status: 'silent', runId };
    }
  };
}

export function gatewayEffects(api: OpenClawPluginApi): Effects {
  return {
    check: httpCheck,
    runTurn: runTurnVia(api),
    deliver,
    log: { info: (m) => api.logger.info(m), warn: (m) => api.logger.warn(m) },
  };
}
