import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, describe, expect, it } from 'vitest';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let gateway: ChildProcess | undefined;
let tempDir: string | undefined;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

// Runs the real gateway, with its mail and state in a temporary folder.
async function startGateway(token?: string): Promise<{ url: string; errors: () => string }> {
  const port = await freePort();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-gateway-auth-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/gateway.ts'], {
    cwd: packageDir,
    env: {
      PATH: process.env.PATH,
      HOME: tempDir,
      AGENT_MAIL_DIR: path.join(tempDir, 'mail'),
      A2A_GATEWAY_STATE_DIR: path.join(tempDir, 'state'),
      A2A_GATEWAY_PORT: String(port),
      ...(token === undefined ? {} : { A2A_GATEWAY_BEARER_TOKEN: token }),
    },
  });
  gateway = child;
  let errors = '';
  child.stderr.on('data', (chunk) => { errors += chunk; });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk) => { if (String(chunk).includes('listening')) resolve(); });
    child.on('exit', (code) => reject(new Error(`gateway exited with ${code}: ${errors}`)));
  });
  return { url: `http://127.0.0.1:${port}`, errors: () => errors };
}

async function call(url: string, authorization?: string): Promise<number> {
  const response = await fetch(`${url}/a2a/isla`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(authorization === undefined ? {} : { authorization }) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'no/such-method' }),
  });
  return response.status;
}

afterEach(() => {
  gateway?.removeAllListeners('exit');
  gateway?.kill();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('gateway authorization', () => {
  it.each([['unset', undefined], ['empty', '']])('refuses every request when the token is %s', async (_, token) => {
    const { url, errors } = await startGateway(token);
    expect(await call(url)).toBe(401);
    expect(await call(url, 'Bearer ')).toBe(401);
    expect(await call(url, 'Bearer undefined')).toBe(401);
    expect((await fetch(`${url}/.well-known/agents.json`)).status).toBe(200);
    expect(errors()).toContain('A2A_GATEWAY_BEARER_TOKEN is not set');
  }, 20_000);

  it('accepts only the configured token', async () => {
    const { url, errors } = await startGateway('test-token');
    expect(await call(url)).toBe(401);
    expect(await call(url, 'Bearer wrong')).toBe(401);
    expect(await call(url, 'Bearer test-token')).toBe(200);
    expect(errors()).not.toContain('A2A_GATEWAY_BEARER_TOKEN');
  }, 20_000);
});
