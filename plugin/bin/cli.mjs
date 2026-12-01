#!/usr/bin/env node
// Session Remote plugin CLI: pair | status | devices | revoke [id] | stop | always-on [on|off] | start-from-watch [on|off] | alert-text [on|off] | quiet-at-computer [on|off] | show-in-app [on|off] | voice [on|off] | quick-replies [add <text> | remove <number> | reset] | name [text]
// Used by the /session-remote:pair and /session-remote:status commands; also fine to run by hand.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { AuthStore } from '../lib/auth.js';
import { makeAudit } from '../lib/audit.js';
import { cleanQuickReplies, computerName } from '../lib/core.js';
import { announceCode, loadRelayCredentials, registerWithRelay, saveRelayCredentials } from '../lib/relay-client.js';
import { installService, removeService, serviceFile, supported as serviceSupported } from './service.mjs';
import { DEFAULT_RELAY, HOME, ensureAgent, hostName, isPaired, local, readJson, agentFile, readSettings, settingsFile } from './common.mjs';

const [cmd = 'status', arg, ...more] = process.argv.slice(2);
const DEFAULT_QUICK_REPLIES = ['Continue', 'Yes', 'No', 'Run the tests'];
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
    // A watch that finds its computer "offline" is no use: unless the owner said no, keep the agent
    // up between sessions and after a restart.
    const settings = readSettings();
    if (settings.alwaysOn === undefined && serviceSupported() && installService()) {
      settings.alwaysOn = true;
      fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
      await stopAgent(); // the agent reads the setting when it starts; the system starts it again
      for (let i = 0; i < 30 && !(await ensureAgent({ start: i > 10 })); i++) await new Promise((r) => setTimeout(r, 200));
      console.log('This computer now stays reachable from the watch whenever it is awake, also after a restart. Turn that off with: always-on off');
    }
  } else if (cmd === 'status') {
    const relay = loadRelayCredentials(HOME);
    const agent = await ensureAgent({ start: false });
    const status = agent ? await local(agent, 'status', {}, 1000) : null;
    const devices = auth.listDevices();
    console.log(`Relay: ${relay ? relay.url : 'not registered yet (run the pair command)'}`);
    console.log(`Background agent: ${status ? `running, relay ${status.relayState}, ${status.sessions} open session(s)` : 'not running (it starts with the next session once a watch is paired)'}`);
    console.log(devices.length ? `Paired devices: ${devices.map((d) => `${d.name} (${d.id})`).join(', ')}` : 'Paired devices: none');
    console.log(`Always on: ${readSettings().alwaysOn === true ? (fs.existsSync(serviceFile()) ? 'on' : 'on (not registered with the system: run "always-on on")') : 'off'}`);
    console.log(`Start from watch: ${readSettings().startFromWatch === true ? 'on' : 'off'}`);
    console.log(`Alert text: ${readSettings().alertText === true ? 'on' : 'off'}`);
    console.log(`Quiet at computer: ${readSettings().quietAtComputer !== false ? 'on' : 'off'}`);
    console.log(`Voice button: ${readSettings().voice?.command ? 'on' : 'off'}`);
    console.log(`Show in Claude app: ${readSettings().showInApp !== false ? 'on' : 'off'}`);
    console.log(`Name on the watch: ${computerName(readSettings().name, hostName())}`);
    console.log(`One-tap replies: ${(cleanQuickReplies(readSettings().quickReplies) ?? DEFAULT_QUICK_REPLIES).join(' | ')}`);
  } else if (cmd === 'voice') {
    const settings = readSettings();
    if (arg === 'on') {
      // Look for a speech-to-text program the way a terminal would find it. Whisper also needs
      // ffmpeg, so the terminal's PATH is kept for running it.
      const r = spawnSync(process.env.SHELL || '/bin/sh', ['-l', '-i', '-c', 'echo "SR_MLX=$(command -v mlx_whisper)"; echo "SR_WHISPER=$(command -v whisper)"; echo "SR_PATH=$PATH"'], { encoding: 'utf8', timeout: 20_000 });
      const found = (k) => new RegExp(`^SR_${k}=(/.*)$`, 'm').exec(r.stdout ?? '')?.[1]?.trim();
      const mlx = found('MLX');
      const whisper = found('WHISPER');
      const command = mlx
        ? [mlx, '{file}', '--model', 'mlx-community/whisper-large-v3-turbo', '--output-dir', '{dir}', '--output-format', 'txt']
        : whisper
          ? [whisper, '{file}', '--model', 'turbo', '--output_dir', '{dir}', '--output_format', 'txt']
          : null;
      if (!command) {
        console.log('No speech-to-text program found on this computer, so the voice button stays off.');
        console.log('Install one, then run this again: `pip install mlx-whisper` (Apple silicon Mac) or `pip install openai-whisper`. Both need ffmpeg.');
        process.exit(0);
      }
      settings.voice = { command, path: found('PATH') };
    } else if (arg === 'off') {
      delete settings.voice;
    } else if (arg) {
      throw new Error('use "on" or "off"');
    }
    if (arg) {
      fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
      await stopAgent(); // the agent reads the setting when it starts
      if (isPaired()) await ensureAgent();
    }
    console.log(settings.voice?.command
      ? `Voice button: on. The watch records up to a minute, and ${path.basename(settings.voice.command[0])} on this computer turns it into text. The recording never leaves this computer and is deleted right after. The first message can take a while: the speech model is downloaded once.`
      : 'Voice button: off. Turn it on with: voice on (needs mlx-whisper or openai-whisper installed on this computer).');
  } else if (cmd === 'quick-replies') {
    const settings = readSettings();
    let list = cleanQuickReplies(settings.quickReplies) ?? [...DEFAULT_QUICK_REPLIES];
    const text = more.join(' ').trim();
    if (arg === 'add') {
      if (!text) throw new Error('say what the reply should be: quick-replies add Commit and push');
      list = cleanQuickReplies([...list, text]);
    } else if (arg === 'remove') {
      const n = Number(text);
      const i = Number.isInteger(n) && n >= 1 ? n - 1 : list.findIndex((r) => r.toLowerCase() === text.toLowerCase());
      if (i < 0 || i >= list.length) throw new Error(`no reply "${text}"; use its number from the list`);
      list.splice(i, 1);
    } else if (arg === 'reset') {
      list = null;
    } else if (arg) {
      throw new Error('use "add <text>", "remove <number>" or "reset"');
    }
    if (arg) {
      if (list?.length) settings.quickReplies = list;
      else delete settings.quickReplies;
      fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
      await stopAgent(); // the agent reads the setting when it starts
      if (isPaired()) await ensureAgent();
    }
    const shown = cleanQuickReplies(settings.quickReplies) ?? DEFAULT_QUICK_REPLIES;
    console.log(`One-tap replies on the watch${settings.quickReplies ? '' : ' (the standard set)'}:`);
    shown.forEach((r, i) => console.log(`  ${i + 1}. ${r}`));
    console.log('Change them with: quick-replies add <text> | remove <number> | reset. Up to eight; the watch picks them up when its app is opened.');
  } else if (cmd === 'name') {
    const settings = readSettings();
    const text = [arg, ...more].filter(Boolean).join(' ').trim();
    if (text) {
      if (text === 'reset') delete settings.name;
      else settings.name = text.slice(0, 40);
      fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
      await stopAgent(); // the agent reads the setting when it starts
      if (isPaired()) await ensureAgent();
    }
    console.log(`This computer is shown on the watch as: ${computerName(settings.name, hostName())}`);
    console.log('Change it with: name <text> (or "name reset" for the computer\'s own name).');
  } else if (cmd === 'show-in-app') {
    const settings = readSettings();
    if (arg === 'on' || arg === 'off') {
      settings.showInApp = arg === 'on';
      fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
      await stopAgent(); // the agent reads the setting when it starts
      if (isPaired()) await ensureAgent();
    } else if (arg) {
      throw new Error('use "on" or "off"');
    }
    console.log(settings.showInApp !== false
      ? 'Show in Claude app: on. A session started from the watch appears in the Claude desktop app when its first reply is in (macOS, with the app installed).'
      : 'Show in Claude app: off. Sessions started from the watch stay in the background; open one with `claude --resume`.');
  } else if (cmd === 'quiet-at-computer') {
    const settings = readSettings();
    if (arg === 'on' || arg === 'off') {
      settings.quietAtComputer = arg === 'on';
      fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
      await stopAgent(); // the agent reads the setting when it starts
      if (isPaired()) await ensureAgent();
    } else if (arg) {
      throw new Error('use "on" or "off"');
    }
    console.log(settings.quietAtComputer !== false
      ? 'Quiet at computer: on. No "finished" alert while you used this computer in the last minute. Approval requests always alert.'
      : 'Quiet at computer: off. Every finished session alerts the watch.');
  } else if (cmd === 'alert-text') {
    const settings = readSettings();
    if (arg === 'on' || arg === 'off') {
      settings.alertText = arg === 'on';
      fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
      await stopAgent(); // the agent reads the setting when it starts
      if (isPaired()) await ensureAgent();
    } else if (arg) {
      throw new Error('use "on" or "off"');
    }
    if (settings.alertText === true) {
      console.log('Alert text: on.');
      console.log('Alerts on the watch show the session name and a short summary of the reply or request.');
      console.log('That text passes through the relay and Apple outside the end-to-end encryption. Turn it off with: alert-text off');
    } else {
      console.log('Alert text: off. Alerts say only that a session finished or needs approval.');
    }
  } else if (cmd === 'always-on') {
    const settings = readSettings();
    if (arg === 'on' || arg === 'off') {
      if (arg === 'on' && !serviceSupported()) throw new Error('always-on works on macOS and Linux');
      settings.alwaysOn = arg === 'on';
      fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
      await stopAgent(); // the agent reads the setting when it starts
      if (arg === 'on') {
        if (!installService() && isPaired()) await ensureAgent();
      } else {
        removeService();
        if (isPaired() && settings.startFromWatch === true) await ensureAgent();
      }
    } else if (arg) {
      throw new Error('use "on" or "off"');
    }
    console.log(settings.alwaysOn === true
      ? 'Always on: on. The background agent runs whenever you are logged in, also after a restart, so the watch can reach this computer any time it is awake. A sleeping computer is still out of reach. Turn it off with: always-on off'
      : 'Always on: off. The background agent runs only while a session is open, so the watch shows this computer as offline in between. Turn it on with: always-on on');
  } else if (cmd === 'start-from-watch') {
    const settings = readSettings();
    if (arg === 'on' || arg === 'off') {
      settings.startFromWatch = arg === 'on';
      fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
      await stopAgent(); // the agent reads the setting when it starts
      if (isPaired()) await ensureAgent();
    } else if (arg) {
      throw new Error('use "on" or "off"');
    }
    if (settings.startFromWatch === true) {
      console.log('Start from watch: on.');
      console.log('A paired watch can start a session in any folder Claude Code was already used in on this computer.');
      console.log('It runs your installed `claude` command for you, with your login, settings and permission rules;');
      console.log('anything that needs approval is asked on the watch and refused if nobody answers.');
      console.log('The background agent keeps running until you log out. Turn it off with: start-from-watch off');
    } else {
      console.log('Start from watch: off. The plugin never starts Claude Code.');
    }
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
    console.error('usage: cli.mjs pair | status | devices | revoke [deviceId] | stop | always-on [on|off] | start-from-watch [on|off] | alert-text [on|off] | quiet-at-computer [on|off] | show-in-app [on|off] | voice [on|off] | quick-replies [add <text> | remove <number> | reset] | name [text]');
    process.exit(2);
  }
} catch (err) {
  const hint = err.message === 'registration_key_required'
    ? 'the relay is not open for new computers yet (set SESSION_REMOTE_RELAY_KEY)'
    : err.message;
  console.error(`Session Remote: ${hint}`);
  process.exit(1);
}
