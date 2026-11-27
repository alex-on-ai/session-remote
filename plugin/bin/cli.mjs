#!/usr/bin/env node
// Session Remote plugin CLI: pair | status | devices | revoke [id] | stop
// Used by the /session-remote:pair and /session-remote:status commands; also fine to run by hand.
import fs from 'node:fs';
import path from 'node:path';
import { AuthStore } from '../lib/auth.js';
import { makeAudit } from '../lib/audit.js';
import { announceCode, loadRelayCredentials, registerWithRelay, saveRelayCredentials } from '../lib/relay-client.js';
import { DEFAULT_RELAY, HOME, ensureAgent, local, readJson, agentFile } from './common.mjs';

const [cmd = 'status', arg] = process.argv.slice(2);
fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
const auth = new AuthStore(path.join(HOME, 'state.json'), { audit: makeAudit(path.join(HOME, 'audit.jsonl')) });

async function stopAgent() {
  const agent = readJson(agentFile());
  if (agent) await local(agent, 'stop', {}, 1000);
  await new Promise((r) => setTimeout(r, 200));
}

try {
  if (cmd === 'pair') {
    let relay = loadRelayCredentials(HOME);
    if (!relay) {
      const url = process.env.SESSION_REMOTE_RELAY ?? DEFAULT_RELAY;
      relay = await registerWithRelay(url, process.env.SESSION_REMOTE_RELAY_KEY);
      saveRelayCredentials(HOME, relay);
      await stopAgent(); // an agent started before registration has no relay connection
    }
    // The agent must be up to answer the watch when it sends the code.
    let agent = null;
    for (let i = 0; i < 30; i++) {
      agent = await ensureAgent();
      const status = agent && (await local(agent, 'status', {}, 1000));
      if (status?.relayState === 'connected') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!agent) throw new Error('could not start the background agent (is Node.js 20 or newer installed?)');
    const { code, expiresAt } = auth.createPairingCode(8);
    await announceCode(relay, code);
    console.log(`Pairing code: ${code.slice(0, 4)} ${code.slice(4)}`);
    console.log(`Type it into the Session Remote app on your watch before ${new Date(expiresAt).toLocaleTimeString()}. It works once.`);
  } else if (cmd === 'status') {
    const relay = loadRelayCredentials(HOME);
    const agent = await ensureAgent({ start: false });
    const status = agent ? await local(agent, 'status', {}, 1000) : null;
    const devices = auth.listDevices();
    console.log(`Relay: ${relay ? relay.url : 'not registered yet (run the pair command)'}`);
    console.log(`Background agent: ${status ? `running, relay ${status.relayState}, ${status.sessions} open session(s)` : 'not running (it starts with the next session once a watch is paired)'}`);
    console.log(devices.length ? `Paired devices: ${devices.map((d) => `${d.name} (${d.id})`).join(', ')}` : 'Paired devices: none');
  } else if (cmd === 'devices') {
    for (const d of auth.listDevices()) console.log(`${d.id}  ${d.name}  paired ${new Date(d.createdAt).toISOString().slice(0, 10)}`);
  } else if (cmd === 'revoke') {
    if (arg) console.log(auth.revoke(arg) ? `Unpaired ${arg}.` : `No device ${arg}.`);
    else {
      auth.revokeAll();
      console.log('All devices unpaired.');
    }
  } else if (cmd === 'stop') {
    await stopAgent();
    console.log('Background agent stopped.');
  } else {
    console.error('usage: cli.mjs pair | status | devices | revoke [deviceId] | stop');
    process.exit(2);
  }
} catch (err) {
  const hint = err.message === 'registration_key_required'
    ? 'the relay is not open for new computers yet (set SESSION_REMOTE_RELAY_KEY)'
    : err.message;
  console.error(`Session Remote: ${hint}`);
  process.exit(1);
}
