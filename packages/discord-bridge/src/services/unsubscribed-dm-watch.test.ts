import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiscordBridgeBinding, DiscordMessageEvent } from '../types/bridge.js';
import {
  WATCHED_DM_SENDERS,
  createUnsubscribedDmWatch,
  formatUnsubscribedDmAlert,
  mailUnsubscribedDmAlert,
  type UnsubscribedDmAlert,
} from './unsubscribed-dm-watch.js';

const MAIL_CLI = process.env.AGENT_MAIL_CLI
  ?? '/Volumes/Repo-Drive/src/agent-comms/packages/mailbox/dist/cli.js';
const SECRET = 'the private words she wrote';
const idOf = (name: string) => Object.keys(WATCHED_DM_SENDERS).find((id) => WATCHED_DM_SENDERS[id] === name)!;
const ALISON = idOf('Alison');
const JEREMY = idOf('Jeremy');

const binding: DiscordBridgeBinding = {
  name: 'isla',
  tokenEnvVar: 'TOKEN_ISLA',
  subscriptions: [{ agentKey: 'isla', channelId: 'dm-subscribed' }],
};

function dm(over: Partial<DiscordMessageEvent> = {}): DiscordMessageEvent {
  return {
    id: '200',
    channel_id: 'dm-unsubscribed',
    content: SECRET,
    author: { id: ALISON, username: 'someone' },
    timestamp: '2026-12-27T14:05:00.000Z',
    ...over,
  };
}

describe('unsubscribed DM watch', () => {
  let root: string;
  let alerts: UnsubscribedDmAlert[];
  const openDm = vi.fn();
  const fetchRecent = vi.fn();

  const makeWatch = (sendAlert = async (alert: UnsubscribedDmAlert) => { alerts.push(alert); }) =>
    createUnsubscribedDmWatch({ contentRoot: root, sendAlert, openDm, fetchRecent });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-watch-'));
    alerts = [];
    openDm.mockReset().mockImplementation(async (_token: string, userId: string) => `dm-with-${userId}`);
    fetchRecent.mockReset().mockResolvedValue([]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('live messages', () => {
    it.each([['Alison', ALISON], ['Jeremy', JEREMY]])('fires when %s DMs a bot that is not subscribed', async (name, id) => {
      await makeWatch().onMessage(binding, dm({ author: { id } }));
      expect(alerts).toEqual([{
        agent: 'isla',
        sender: name,
        channelId: 'dm-unsubscribed',
        messages: [{ id: '200', timestamp: '2026-12-27T14:05:00.000Z' }],
      }]);
    });

    it('fires for a message with no text, such as a sticker', async () => {
      await makeWatch().onMessage(binding, dm({ content: '' }));
      expect(alerts).toHaveLength(1);
    });

    it.each([
      ['a subscribed DM', { channel_id: 'dm-subscribed' }],
      ['a server channel', { guild_id: 'g1' }],
      ['anyone else', { author: { id: '999' } }],
    ])('stays quiet for %s', async (_label, over) => {
      await makeWatch().onMessage(binding, dm(over));
      expect(alerts).toEqual([]);
    });

    it('alerts once per message, including after a restart', async () => {
      await makeWatch().onMessage(binding, dm());
      await makeWatch().onMessage(binding, dm());
      expect(alerts).toHaveLength(1);
      await makeWatch().onMessage(binding, dm({ id: '201' }));
      expect(alerts).toHaveLength(2);
    });

    it('never throws when the alert cannot be sent, and leaves it to be retried', async () => {
      const failing = makeWatch(async () => { throw new Error('mail is down'); });
      await expect(failing.onMessage(binding, dm())).resolves.toBeUndefined();

      openDm.mockImplementation(async (_t: string, id: string) => (id === ALISON ? 'dm-unsubscribed' : 'dm-other'));
      fetchRecent.mockImplementation(async (_t: string, channel: string) => (channel === 'dm-unsubscribed' ? [dm()] : []));
      await makeWatch().onReady(binding, 'token');
      expect(alerts).toHaveLength(1);
    });
  });

  describe('check on every connect', () => {
    it('finds DMs that arrived while disconnected, and does not repeat them', async () => {
      fetchRecent.mockImplementation(async (_t: string, channel: string) => (
        channel === `dm-with-${ALISON}` ? [dm({ id: '302' }), dm({ id: '301' })] : []
      ));
      const watch = makeWatch();
      await watch.onReady(binding, 'token');
      await watch.onReady(binding, 'token');
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.sender).toBe('Alison');
      expect(alerts[0]!.messages.map((m) => m.id)).toEqual(['301', '302']);
    });

    it('leaves out messages the bot already answered', async () => {
      fetchRecent.mockImplementation(async (_t: string, channel: string) => (
        channel === `dm-with-${ALISON}`
          ? [dm({ id: '303' }), dm({ id: '302', author: { id: 'bot', bot: true } }), dm({ id: '301' })]
          : []
      ));
      await makeWatch().onReady(binding, 'token');
      expect(alerts[0]!.messages.map((m) => m.id)).toEqual(['303']);
    });

    it('does not read a DM the bot is subscribed to', async () => {
      openDm.mockResolvedValue('dm-subscribed');
      await makeWatch().onReady(binding, 'token');
      expect(fetchRecent).not.toHaveBeenCalled();
      expect(alerts).toEqual([]);
    });

    it('still checks the other sender when one lookup fails', async () => {
      openDm.mockImplementation(async (_t: string, id: string) => {
        if (id === JEREMY) throw new Error('403');
        return 'dm-unsubscribed';
      });
      fetchRecent.mockResolvedValue([dm()]);
      await makeWatch().onReady(binding, 'token');
      expect(alerts.map((a) => a.sender)).toEqual(['Alison']);
    });
  });

  describe('alerts file', () => {
    const statePath = () => path.join(root, 'bridge', 'unsubscribed-dm-alerts.json');

    it.each([
      ['half-written', '{"isla:dm-unsub'],
      ['not an object', 'null'],
      ['holding a bad id', '{"isla:dm-unsubscribed":"abc"}'],
    ])('still alerts when the file is %s, and keeps the damaged copy', async (_label, damaged) => {
      fs.mkdirSync(path.dirname(statePath()), { recursive: true });
      fs.writeFileSync(statePath(), damaged);

      await makeWatch().onMessage(binding, dm());
      expect(alerts).toHaveLength(1);
      await makeWatch().onMessage(binding, dm());

      expect(alerts).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(statePath(), 'utf8'))).toEqual({ 'isla:dm-unsubscribed': '200' });
      const kept = fs.readdirSync(path.dirname(statePath())).filter((name) => name.includes('.damaged-'));
      expect(kept).toHaveLength(1);
      expect(fs.readFileSync(path.join(path.dirname(statePath()), kept[0]!), 'utf8')).toBe(damaged);
    });

    it('replaces the file in one step, so a crash cannot leave half of it', async () => {
      const rename = vi.spyOn(fs, 'renameSync');
      const write = vi.spyOn(fs, 'writeFileSync');
      await makeWatch().onMessage(binding, dm());
      expect(write.mock.calls.map(([target]) => target)).not.toContain(statePath());
      expect(rename).toHaveBeenCalledWith(expect.any(String), statePath());
    });
  });

  it('logs the result of every connect check, including when there is nothing to report', async () => {
    openDm.mockImplementation(async (_t: string, id: string) => (id === JEREMY ? 'dm-subscribed' : 'dm-unsubscribed'));
    await makeWatch().onReady(binding, 'token');
    const lines = vi.mocked(console.log).mock.calls.map(([line]) => line);
    expect(lines).toContain('[discord-bridge] [isla] DM check: Alison 0 message(s), 0 unanswered');
    expect(lines).toContain('[discord-bridge] [isla] DM check: Jeremy subscribed');
  });

  it('keeps the message text out of the alert, the state file and the logs', async () => {
    const watch = makeWatch();
    await watch.onMessage(binding, dm());
    const { subject, body } = formatUnsubscribedDmAlert(alerts[0]!);
    const state = fs.readFileSync(path.join(root, 'bridge', 'unsubscribed-dm-alerts.json'), 'utf8');
    const logged = JSON.stringify([vi.mocked(console.log).mock.calls, vi.mocked(console.error).mock.calls]);
    for (const text of [JSON.stringify(alerts), subject, body, state, logged]) expect(text).not.toContain(SECRET);
    expect(subject).toBe("Alison's DM to isla was not delivered");
    expect(body).toContain('2026-12-27 09:05 ET');
  });

  it.skipIf(!fs.existsSync(MAIL_CLI))('is accepted by the real mail command', async () => {
    const env = { ...process.env, AGENT_MAIL_DIR: root };
    await mailUnsubscribedDmAlert(
      { agent: 'nova', sender: 'Alison', channelId: '1', messages: [{ id: '2', timestamp: '2026-12-27T14:05:00.000Z' }] },
      { cliPath: MAIL_CLI, env },
    );
    const inbox = execFileSync(process.execPath, [MAIL_CLI, 'inbox', '--agent', 'isla'], { env, encoding: 'utf8' });
    expect(inbox).toContain("Alison's DM to nova was not delivered");
  });
});
