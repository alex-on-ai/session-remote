// Shared by the hook client, the agent and the CLI.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOME = process.env.SESSION_REMOTE_HOME ?? path.join(os.homedir(), '.session-remote');
export const DEFAULT_RELAY = 'https://relay.highcraft.io';
const AGENT_FILE = path.join(HOME, 'agent.json');
const here = path.dirname(fileURLToPath(import.meta.url));

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export const agentFile = () => AGENT_FILE;

/** Nothing leaves this computer until a watch has been paired. */
export function isPaired() {
  return (readJson(path.join(HOME, 'state.json'))?.tokens ?? []).length > 0;
}

/** Talk to the local agent. Resolves with the parsed JSON body, or null on any failure. */
export async function local(agent, name, body, timeoutMs) {
  try {
    const res = await fetch(`http://127.0.0.1:${agent.port}/local/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-local-secret': agent.secret },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function alive(agent) {
  if (!agent?.port) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${agent.port}/healthz`, { signal: AbortSignal.timeout(500) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Return the running agent's address, starting the agent if needed. Null if it will not start. */
export async function ensureAgent({ start = true } = {}) {
  let agent = readJson(AGENT_FILE);
  if (await alive(agent)) return agent;
  if (!start) return null;
  spawn(process.execPath, [path.join(here, 'agent.mjs')], { detached: true, stdio: 'ignore', env: process.env }).unref();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    agent = readJson(AGENT_FILE);
    if (await alive(agent)) return agent;
  }
  return null;
}
