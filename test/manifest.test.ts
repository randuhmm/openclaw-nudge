import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(readFileSync(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));

describe('openclaw.plugin.json', () => {
  it('loads at gateway startup (needed for the service and hooks on OpenClaw 2026.11)', () => {
    expect(manifest.activation?.onStartup).toBe(true);
    expect(manifest.id).toBe('nudge');
  });
});
