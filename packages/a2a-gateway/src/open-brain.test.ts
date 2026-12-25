import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOpenBrainA2ALogger } from './open-brain.js';
import type { A2ATaskRecord } from './types.js';

// OB1 key rotation (isla msg_cf7a7254; eli msg_5c04f511 item 2): both keys travel as headers,
// never in the URL, because Kong logs the full request URI.
describe('a2a-gateway Open Brain capture', () => {
  let tmp: string;
  let saved: NodeJS.ProcessEnv;

  beforeEach(() => {
    saved = { ...process.env };
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-ob1-'));
    fs.writeFileSync(path.join(tmp, 'ob1.env'), 'SUPABASE_PROJECT_URL=https://example.supabase.co\n');
    fs.writeFileSync(path.join(tmp, 'key.txt'), 'mcp-secret\n');
    fs.mkdirSync(path.join(tmp, 'agents', 'eli', '.open-brain'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'agents', 'eli', '.open-brain', 'memory.env'), 'AGENT_MEMORY_AGENT_ID=eli\nAGENT_MEMORY_KEY=agent-secret\n');
    process.env.OPEN_BRAIN_ENV_PATH = path.join(tmp, 'ob1.env');
    process.env.OPEN_BRAIN_ACCESS_KEY_PATH = path.join(tmp, 'key.txt');
    process.env.AGENTS_ROOT = path.join(tmp, 'agents');
    delete process.env.OPEN_BRAIN_MCP_ACCESS_KEY;
    delete process.env.OPEN_BRAIN_RUNTIME_DISABLED;
  });

  afterEach(() => {
    process.env = saved;
    vi.unstubAllGlobals();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('sends x-brain-key and x-agent-memory-key to a key-free URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => 'data: {"result":{"content":[{"type":"text","text":"ok"}]},"jsonrpc":"2.0","id":1}\n\n',
    });
    vi.stubGlobal('fetch', fetchMock);
    const record = {
      id: 't1', agentKey: 'eli', remoteAgent: 'remote', contextId: null, messageId: 'm1',
      correlationId: 'c1', state: 'submitted', text: 'hello', createdAt: 'x', updatedAt: 'x',
    } as unknown as A2ATaskRecord;

    createOpenBrainA2ALogger().captureInbound(record, { id: 'mail-1' } as never);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://example.supabase.co/functions/v1/open-brain-mcp');
    expect(init.headers['x-brain-key']).toBe('mcp-secret');
    expect(init.headers['x-agent-memory-key']).toBe('agent-secret');
  });
});
