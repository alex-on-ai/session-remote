// The title the Claude desktop app shows for a session, read from the app's own session files.
// Sessions the app starts by itself (a project's thread running on this computer, for one) carry
// their name only there, not in the transcript. The files and their format are not documented, so
// this is best effort: any surprise means no title, and the watch shows what it showed before.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Where the desktop app keeps one JSON file per session: <root>/<account>/<organization>/local_<id>.json */
function sessionsRoot() {
  if (process.env.SESSION_REMOTE_APP_SESSIONS) return process.env.SESSION_REMOTE_APP_SESSIONS;
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
  if (process.platform === 'win32') return path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Claude', 'claude-code-sessions');
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'Claude', 'claude-code-sessions');
}

// Names the app gives a session before it has a real one.
const PLACEHOLDER = /^(Local session \(from a project\)|Remote Control session\b.*)$/;
const HEAD = 512; // the session id sits in the first bytes of each file
const LIMIT = 4_000_000;
const NEWEST = 40;

const subdirs = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
};

/** @returns {string|undefined} the app's title for the Claude Code session with this id */
export function appTitle(sessionId, root = sessionsRoot()) {
  try {
    if (typeof sessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(sessionId)) return undefined;
    const files = [];
    for (const dir of subdirs(root).flatMap(subdirs)) {
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith('local_') || !name.endsWith('.json')) continue;
        const file = path.join(dir, name);
        files.push({ file, mtime: fs.statSync(file).mtimeMs });
      }
    }
    // A session that is running was written to a moment ago: look at the newest files first.
    files.sort((a, b) => b.mtime - a.mtime);
    // Only those: a hook waits on this, and opening every file the app ever wrote takes seconds
    // on a busy computer, long enough for the hook to be cancelled and the event to be lost.
    files.length = Math.min(files.length, NEWEST);
    const needle = `"cliSessionId":"${sessionId}"`;
    const head = Buffer.alloc(HEAD);
    for (const { file } of files) {
      const fd = fs.openSync(file, 'r');
      let found;
      try {
        found = head.toString('utf8', 0, fs.readSync(fd, head, 0, HEAD, 0)).includes(needle);
      } finally {
        fs.closeSync(fd);
      }
      if (!found) continue;
      if (fs.statSync(file).size > LIMIT) return undefined;
      const title = JSON.parse(fs.readFileSync(file, 'utf8')).title;
      if (typeof title !== 'string') return undefined;
      const clean = title.replace(/\s+/g, ' ').trim();
      return clean && !PLACEHOLDER.test(clean) ? clean.slice(0, 200) : undefined;
    }
  } catch {
    /* no title */
  }
  return undefined;
}
