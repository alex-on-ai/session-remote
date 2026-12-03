// Folders Claude Code was already used in on this computer, read from its own session history.
// Lets a watch start a session in them before the plugin has seen a session there itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HEAD_BYTES = 256 * 1024;

/** The working folder recorded in a session file, or null. Only the start of the file is read. */
function cwdOf(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    for (const line of buf.toString('utf8', 0, n).split('\n')) {
      if (!line.includes('"cwd"')) continue;
      try {
        const cwd = JSON.parse(line).cwd;
        if (typeof cwd === 'string' && path.isAbsolute(cwd)) return cwd;
      } catch {
        /* a cut-off or foreign line */
      }
    }
  } catch {
    /* unreadable file */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}

/**
 * @param {{root?: string, limit?: number}} [o] root: Claude Code's projects folder.
 * @returns {Record<string, number>} folder -> when it was last used (ms), newest `limit` only, existing folders only.
 */
export function historyDirs({ root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects'), limit = 30 } = {}) {
  const found = new Map();
  let projects = [];
  try {
    projects = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return {};
  }
  for (const p of projects) {
    const folder = path.join(root, p.name);
    let files = [];
    try {
      files = fs.readdirSync(folder).filter((f) => f.endsWith('.jsonl'))
        .map((f) => ({ file: path.join(folder, f), at: fs.statSync(path.join(folder, f)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
    } catch {
      continue;
    }
    for (const { file, at } of files.slice(0, 3)) {
      const dir = cwdOf(file);
      if (!dir) continue;
      if (dir.includes(`${path.sep}.claude${path.sep}worktrees${path.sep}`)) break; // a temporary copy, not a project
      try {
        if (!fs.statSync(dir).isDirectory()) break;
      } catch {
        break; // the folder is gone
      }
      found.set(dir, Math.max(found.get(dir) ?? 0, Math.round(at)));
      break;
    }
  }
  return Object.fromEntries([...found].sort((a, b) => b[1] - a[1]).slice(0, limit));
}

/** Saved folders win where both know one; the newer time is kept. */
export function mergeDirs(saved, history, limit = 30) {
  const all = new Map(Object.entries(history ?? {}));
  for (const [d, t] of Object.entries(saved ?? {})) all.set(d, Math.max(all.get(d) ?? 0, t));
  return Object.fromEntries([...all].sort((a, b) => b[1] - a[1]).slice(0, limit));
}
