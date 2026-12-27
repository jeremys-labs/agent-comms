import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({
  args: [] as any[][],
  onMessage: vi.fn(async () => {}),
  onReady: vi.fn(async () => {}),
}));

vi.mock('./services/discord-gateway-client.js', () => ({
  DiscordGatewayClient: class {
    selfUserId = 'bot';
    constructor(...args: any[]) { seen.args.push(args); }
    connect() {}
    close() {}
  },
}));
vi.mock('./services/unsubscribed-dm-watch.js', () => ({
  createUnsubscribedDmWatch: () => ({ onMessage: seen.onMessage, onReady: seen.onReady }),
  mailUnsubscribedDmAlert: vi.fn(),
}));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-'));
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it('hands every live message and every connect to the unsubscribed DM watch', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const configPath = path.join(root, 'discord.json');
  fs.writeFileSync(configPath, JSON.stringify({
    bindings: [{ name: 'isla', tokenEnvVar: 'GW_TEST_TOKEN', subscriptions: [{ agentKey: 'isla', channelId: 'c1' }] }],
  }));
  vi.stubEnv('AGENT_COMMS_CONTENT_ROOT', root);
  vi.stubEnv('DISCORD_BRIDGE_CONFIG', configPath);
  vi.stubEnv('DISCORD_BRIDGE_SOCKET_PATH', path.join(root, 's.sock'));
  vi.stubEnv('DISCORD_BRIDGE_BACKFILL_INTERVAL_MS', '0');
  vi.stubEnv('DISCORD_BRIDGE_SOCKET_WATCH_MS', '0');
  vi.stubEnv('DISCORD_BRIDGE_RUNTIME_WAKE_DISABLED', '1');
  vi.stubEnv('GW_TEST_TOKEN', 'tok');

  await import('./gateway.js');
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('outbound HTTP listening')));

  const [token, onMessage, onReady] = seen.args[0]!;
  expect(token).toBe('tok');
  const event = { id: '1', channel_id: 'not-subscribed', content: 'x', author: { id: 'u' } };
  onMessage(event);
  expect(seen.onMessage).toHaveBeenCalledWith(expect.objectContaining({ name: 'isla' }), event);
  onReady();
  expect(seen.onReady).toHaveBeenCalledWith(expect.objectContaining({ name: 'isla' }), 'tok');

  onMessage({ id: '2', channel_id: 'c1', content: 'hello', author: { id: 'u' } });
  expect(fs.readFileSync(path.join(root, 'bridge', 'inbox', 'isla.jsonl'), 'utf8')).toContain('hello');
});
