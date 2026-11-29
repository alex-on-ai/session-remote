// Shared by the hook client, the agent and the CLI.
import { execFileSync, spawn } from 'node:child_process';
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

/** This computer's own name: the one set in System Settings on a Mac, the host name elsewhere. */
export function hostName() {
  if (process.platform === 'darwin') {
    try {
      const name = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim();
      if (name) return name;
    } catch {
      /* fall through */
    }
  }
  return os.hostname();
}

/** Owner's choices: { startFromWatch?: boolean, claude?: string (path to the claude command) }. */
export const settingsFile = () => path.join(HOME, 'settings.json');
export const readSettings = () => readJson(settingsFile()) ?? {};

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

/**
 * Environment for the background agent: an allowlist, so nothing a session happens to carry
 * (Claude login tokens, API keys, other secrets) is ever held by a process that talks to the network.
 */
const AGENT_ENV = /^(SESSION_REMOTE_.*|HOME|USER|LOGNAME|PATH|SHELL|TMPDIR|TEMP|TMP|LANG|LC_.*|TZ|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|HOMEDRIVE|HOMEPATH|HTTPS?_PROXY|NO_PROXY|ALL_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR)$/i;
export function agentEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => AGENT_ENV.test(k)));
}

/** Return the running agent's address, starting the agent if needed. Null if it will not start. */
export async function ensureAgent({ start = true } = {}) {
  let agent = readJson(AGENT_FILE);
  if (await alive(agent)) return agent;
  if (!start) return null;
  spawn(process.execPath, [path.join(here, 'agent.mjs')], { detached: true, stdio: 'ignore', env: agentEnv() }).unref();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    agent = readJson(AGENT_FILE);
    if (await alive(agent)) return agent;
  }
  return null;
}
