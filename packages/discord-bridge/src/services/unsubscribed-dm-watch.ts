/**
 * Tells Isla when Alison or Jeremy DMs a bot that is not subscribed to that DM.
 *
 * The router drops such a message without a trace, which hid four of Alison's
 * DMs between October and December 2026. An alert says who, which agent and
 * when. It never carries the message text.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DiscordBridgeBinding, DiscordMessageEvent } from '../types/bridge.js';
import { matchesSubscription } from './bridge-router.js';
import { snowflakeCompare } from './snowflake.js';

export const WATCHED_DM_SENDERS: Record<string, string> = {
  '1395544789562298419': 'Alison',
  '1030632000756920371': 'Jeremy',
};

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DEFAULT_AGENT_MAIL_DIR = '/Volumes/Repo-Drive/agents/SHARED/agent-mail';

export interface UnsubscribedDmAlert {
  agent: string;
  sender: string;
  channelId: string;
  messages: Array<{ id: string; timestamp?: string }>;
}

export interface UnsubscribedDmWatchOptions {
  contentRoot: string;
  sendAlert: (alert: UnsubscribedDmAlert) => Promise<void>;
  openDm?: (token: string, userId: string) => Promise<string>;
  fetchRecent?: (token: string, channelId: string) => Promise<DiscordMessageEvent[]>;
}

async function discordJson<T>(token: string, route: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${DISCORD_API_BASE}${route}`, {
    ...init,
    headers: { authorization: `Bot ${token}`, 'content-type': 'application/json' },
  });
  if (!response.ok) throw new Error(`Discord ${route} failed: ${response.status} ${response.statusText}`);
  return await response.json() as T;
}

/** Discord has no "list my DMs" for bots. This returns the DM's id and sends nothing to the person. */
async function openDmChannel(token: string, userId: string): Promise<string> {
  const channel = await discordJson<{ id: string }>(token, '/users/@me/channels', {
    method: 'POST',
    body: JSON.stringify({ recipient_id: userId }),
  });
  return channel.id;
}

function fetchRecentMessages(token: string, channelId: string): Promise<DiscordMessageEvent[]> {
  return discordJson(token, `/channels/${channelId}/messages?limit=100`);
}

function isSubscribed(binding: DiscordBridgeBinding, channelId: string): boolean {
  const probe: DiscordMessageEvent = { id: '', channel_id: channelId, content: '' };
  return binding.subscriptions.some((subscription) => matchesSubscription(subscription, probe));
}

export function createUnsubscribedDmWatch(options: UnsubscribedDmWatchOptions) {
  const { contentRoot, sendAlert, openDm = openDmChannel, fetchRecent = fetchRecentMessages } = options;
  const statePath = path.join(contentRoot, 'bridge', 'unsubscribed-dm-alerts.json');
  const dmChannelIds = new Map<string, string>();
  let queue: Promise<void> = Promise.resolve();

  /** A damaged file is set aside and treated as empty: a repeat alert is fine, a missing one is not. */
  function readAlerted(): Record<string, string> {
    if (!fs.existsSync(statePath)) return {};
    try {
      const alerted = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, string>;
      for (const id of Object.values(alerted)) BigInt(id);
      return alerted;
    } catch (error) {
      console.error(`[discord-bridge] unsubscribed DM alerts file is damaged, starting a new one: ${String(error)}`);
      try {
        fs.renameSync(statePath, `${statePath}.damaged-${Date.now()}`);
      } catch (renameError) {
        console.error(`[discord-bridge] could not set the damaged file aside: ${String(renameError)}`);
      }
      return {};
    }
  }

  function writeAlerted(alerted: Record<string, string>): void {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(alerted, null, 2));
    fs.renameSync(tmp, statePath);
  }

  async function alertOnce(binding: DiscordBridgeBinding, sender: string, channelId: string, events: DiscordMessageEvent[]): Promise<void> {
    const key = `${binding.name}:${channelId}`;
    const alerted = readAlerted();
    const messages = events
      .filter((event) => !alerted[key] || snowflakeCompare(event.id, alerted[key]) > 0)
      .sort((a, b) => snowflakeCompare(a.id, b.id))
      .map(({ id, timestamp }) => ({ id, timestamp }));
    if (messages.length === 0) return;

    await sendAlert({ agent: binding.name, sender, channelId, messages });
    // Recorded only after the send worked, so a failed alert is retried on the next connect.
    writeAlerted({ ...alerted, [key]: messages.at(-1)!.id });
    console.log(`[discord-bridge] [${binding.name}] alerted: ${messages.length} unsubscribed DM(s) from ${sender}`);
  }

  /** One at a time, so a live message and a connect check cannot both alert on the same DM. */
  function enqueue(binding: DiscordBridgeBinding, sender: string, channelId: string, events: DiscordMessageEvent[]): Promise<void> {
    queue = queue
      .then(() => alertOnce(binding, sender, channelId, events))
      .catch((error) => console.error(`[discord-bridge] [${binding.name}] unsubscribed DM alert failed:`, error));
    return queue;
  }

  return {
    async onMessage(binding: DiscordBridgeBinding, event: DiscordMessageEvent): Promise<void> {
      const sender = WATCHED_DM_SENDERS[event.author?.id ?? ''];
      if (!sender || event.guild_id || isSubscribed(binding, event.channel_id)) return;
      await enqueue(binding, sender, event.channel_id, [event]);
    },

    /** Runs on every connect: a DM sent while the bot was disconnected never arrives as a live event. */
    async onReady(binding: DiscordBridgeBinding, token: string): Promise<void> {
      for (const [userId, sender] of Object.entries(WATCHED_DM_SENDERS)) {
        try {
          const cacheKey = `${binding.name}:${userId}`;
          const channelId = dmChannelIds.get(cacheKey) ?? await openDm(token, userId);
          dmChannelIds.set(cacheKey, channelId);
          if (isSubscribed(binding, channelId)) {
            console.log(`[discord-bridge] [${binding.name}] DM check: ${sender} subscribed`);
            continue;
          }

          const newestFirst = (await fetchRecent(token, channelId)).sort((a, b) => snowflakeCompare(b.id, a.id));
          const lastReply = newestFirst.findIndex((event) => event.author?.id !== userId);
          const unanswered = lastReply === -1 ? newestFirst : newestFirst.slice(0, lastReply);
          const total = newestFirst.filter((event) => event.author?.id === userId).length;
          // Logged even at zero, so a quiet check can be told apart from one that never ran.
          console.log(`[discord-bridge] [${binding.name}] DM check: ${sender} ${total} message(s), ${unanswered.length} unanswered`);
          await enqueue(binding, sender, channelId, unanswered);
        } catch (error) {
          console.error(`[discord-bridge] [${binding.name}] could not check for DMs from ${sender}: ${String(error)}`);
        }
      }
    },
  };
}

function easternTime(timestamp?: string): string {
  const date = new Date(timestamp ?? '');
  if (Number.isNaN(date.getTime())) return 'time unknown';
  // sv-SE formats as YYYY-MM-DD HH:mm.
  return `${date.toLocaleString('sv-SE', { timeZone: 'America/New_York', dateStyle: 'short', timeStyle: 'short' })} ET`;
}

export function formatUnsubscribedDmAlert(alert: UnsubscribedDmAlert): { subject: string; body: string } {
  return {
    subject: `${alert.sender}'s DM to ${alert.agent} was not delivered`,
    body: [
      `Agent: ${alert.agent}`,
      `Sender: ${alert.sender}`,
      `Channel: ${alert.channelId}`,
      `Messages: ${alert.messages.length}`,
      ...alert.messages.map((message) => `- ${easternTime(message.timestamp)}`),
      '',
      `The Discord gateway is not subscribed to this DM, so ${alert.agent} has not seen it.`,
      `To deliver future ones, add the channel to ${alert.agent}'s access.json and restart the gateway.`,
    ].join('\n'),
  };
}

export async function mailUnsubscribedDmAlert(
  alert: UnsubscribedDmAlert,
  options: { cliPath?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const cliPath = options.cliPath ?? fileURLToPath(new URL('../../../mailbox/dist/cli.js', import.meta.url));
  const { subject, body } = formatUnsubscribedDmAlert(alert);
  await promisify(execFile)(process.execPath, [
    cliPath, 'send', '--from', 'eli', '--to', 'isla', '--type', 'alert', '--priority', 'high',
    '--subject', subject, '--body', body,
  ], { env: { AGENT_MAIL_DIR: DEFAULT_AGENT_MAIL_DIR, ...(options.env ?? process.env) }, timeout: 30_000 });
}
