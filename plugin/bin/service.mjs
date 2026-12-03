// "Always on": keeps the background agent running without an open session, and brings it back
// after a restart or a crash, so the watch can reach this computer whenever it is awake. Uses the
// system's own per-user service manager (launchd on macOS, systemd on Linux): no root, nothing
// outside the user's account, removed again with `always-on off`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentEnv } from './common.mjs';

const LABEL = 'io.highcraft.sessionremote.agent';
const UNIT = 'session-remote-agent.service';
const agentPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'agent.mjs');
// Tests point this at a scratch folder: the file is written, the system is left alone.
const testDir = process.env.SESSION_REMOTE_SERVICE_DIR;
// A non-standard home is a test or a second copy: never register that with the system.
const allowed = () => Boolean(testDir) || !process.env.SESSION_REMOTE_HOME;

export const supported = () => process.platform === 'darwin' || process.platform === 'linux';

export function serviceFile() {
  const name = process.platform === 'darwin' ? `${LABEL}.plist` : UNIT;
  if (testDir) return path.join(testDir, name);
  return process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'LaunchAgents', name)
    : path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'systemd', 'user', name);
}

const xml = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const run = (cmd, args) => {
  if (testDir) return true;
  try {
    execFileSync(cmd, args, { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
};

function contents() {
  const env = agentEnv();
  if (process.platform === 'darwin') {
    const vars = Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join('\n');
    // KeepAlive restarts it after a crash; StartInterval starts it again if it stepped aside for
    // another agent that has since gone.
    // Interactive: the agent starts Claude Code and the speech model for someone who is waiting at
    // their watch. As a background job, all of that ran throttled and several times slower.
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(agentPath)}</string></array>
  <key>EnvironmentVariables</key><dict>
${vars}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StartInterval</key><integer>300</integer>
  <key>ProcessType</key><string>Interactive</string>
</dict></plist>
`;
  }
  const vars = Object.entries(env).filter(([, v]) => !/[\n"]/.test(v)).map(([k, v]) => `Environment="${k}=${v}"`).join('\n');
  return `[Unit]
Description=Session Remote agent (lets the paired watch reach this computer)

[Service]
ExecStart="${process.execPath}" "${agentPath}"
${vars}
Restart=always
RestartSec=120

[Install]
WantedBy=default.target
`;
}

/** Register the agent with the system. Returns false where that is not possible. */
export function installService() {
  if (!supported() || !allowed()) return false;
  const file = serviceFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents(), { mode: 0o600 });
  if (process.platform === 'darwin') {
    const domain = `gui/${process.getuid()}`;
    run('/bin/launchctl', ['bootout', `${domain}/${LABEL}`]);
    return run('/bin/launchctl', ['bootstrap', domain, file]);
  }
  run('systemctl', ['--user', 'daemon-reload']);
  return run('systemctl', ['--user', 'enable', '--now', UNIT]);
}

export function removeService() {
  if (!supported() || !allowed()) return;
  if (process.platform === 'darwin') run('/bin/launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`]);
  else run('systemctl', ['--user', 'disable', '--now', UNIT]);
  fs.rmSync(serviceFile(), { force: true });
}

/** After a plugin update the agent lives in a new folder: point the service at it. Cheap when nothing changed. */
export function refreshService() {
  try {
    if (!supported() || !allowed()) return;
    const file = serviceFile();
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8').includes(agentPath)) return;
    installService();
  } catch {
    /* the next session tries again */
  }
}
