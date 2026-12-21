import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseRecipients } from './recipients.js';

const roots: string[] = [];

function agentsRoot(...agents: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mail-agents-'));
  roots.push(root);
  for (const agent of agents) fs.mkdirSync(path.join(root, agent));
  fs.mkdirSync(path.join(root, 'SHARED'));
  fs.writeFileSync(path.join(root, 'SHARED', 'roster.json'), JSON.stringify({
    agents: agents.map((key) => ({ key })),
  }));
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('parseRecipients', () => {
  it('splits a comma list into known agent keys', () => {
    expect(parseRecipients('eli, marcus,isla', agentsRoot('eli', 'marcus', 'isla')))
      .toEqual(['eli', 'marcus', 'isla']);
  });

  it('rejects the space-joined malformed duplicate from the 2026-12-13 tune-up', () => {
    expect(() => parseRecipients('eli hank hercule', agentsRoot('eli', 'hank', 'hercule')))
      .toThrow('Use a comma-separated list of agent keys');
  });

  it('rejects a key that is not a known agent directory', () => {
    expect(() => parseRecipients('nobody', agentsRoot('eli')))
      .toThrow('Unknown agent-mail recipient: nobody');
  });

  it.each(['SHARED-eli-loop-close', 'coordination'])(
    'rejects non-agent directory %s even when it exists under agents root',
    (directory) => {
      const root = agentsRoot('eli');
      fs.mkdirSync(path.join(root, directory));
      expect(() => parseRecipients(directory, root))
        .toThrow(`Unknown agent-mail recipient: ${directory.toLowerCase()}`);
    },
  );

  it('requires both roster membership and an agent directory', () => {
    const root = agentsRoot('eli', 'ace');
    fs.rmSync(path.join(root, 'ace'), { recursive: true });
    expect(() => parseRecipients('ace', root)).toThrow('Unknown agent-mail recipient: ace');
  });
});
