import fs from 'fs';
import path from 'path';

const DEFAULT_AGENTS_ROOT = '/Volumes/Repo-Drive/agents';

export function parseRecipients(
  value: string,
  agentsRoot = process.env.AGENTS_ROOT ?? DEFAULT_AGENTS_ROOT,
): string[] {
  const recipients = value.split(',').map((part) => part.trim()).filter(Boolean);
  if (recipients.length === 0) throw new Error('agent-mail --to requires at least one agent');

  const unique = [...new Set(recipients)];
  for (const recipient of unique) {
    if (/\s/.test(recipient)) {
      throw new Error(`Invalid agent-mail recipient ${JSON.stringify(recipient)}. Use a comma-separated list of agent keys.`);
    }
    const agentDir = path.join(agentsRoot, recipient);
    if (recipient === 'SHARED' || !fs.statSync(agentDir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Unknown agent-mail recipient: ${recipient}`);
    }
  }
  return unique;
}
