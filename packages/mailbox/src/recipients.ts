import fs from 'fs';
import path from 'path';

const DEFAULT_AGENTS_ROOT = '/Volumes/Repo-Drive/agents';

interface RosterFile {
  agents?: Array<{ key?: unknown }>;
}

function rosterKeys(agentsRoot: string): Set<string> {
  const rosterPath = path.join(agentsRoot, 'SHARED', 'roster.json');
  let parsed: RosterFile;
  try {
    parsed = JSON.parse(fs.readFileSync(rosterPath, 'utf8')) as RosterFile;
  } catch (error) {
    throw new Error(`Cannot read agent roster ${rosterPath}: ${String(error)}`);
  }
  if (!Array.isArray(parsed.agents)) throw new Error(`Invalid agent roster: ${rosterPath}`);
  return new Set(parsed.agents.flatMap((agent) =>
    typeof agent.key === 'string' ? [agent.key.toLowerCase()] : []
  ));
}

export function parseRecipients(
  value: string,
  agentsRoot = process.env.AGENTS_ROOT ?? DEFAULT_AGENTS_ROOT,
): string[] {
  const recipients = value.split(',').map((part) => part.trim().toLowerCase()).filter(Boolean);
  if (recipients.length === 0) throw new Error('agent-mail --to requires at least one agent');

  const unique = [...new Set(recipients)];
  const knownAgents = rosterKeys(agentsRoot);
  for (const recipient of unique) {
    if (/\s/.test(recipient)) {
      throw new Error(`Invalid agent-mail recipient ${JSON.stringify(recipient)}. Use a comma-separated list of agent keys.`);
    }
    const agentDir = path.join(agentsRoot, recipient);
    if (!knownAgents.has(recipient) || !fs.statSync(agentDir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Unknown agent-mail recipient: ${recipient}`);
    }
  }
  return unique;
}
