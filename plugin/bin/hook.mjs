#!/usr/bin/env node
// Hook entry point. Claude Code runs this for the events in hooks/hooks.json and passes the event
// as JSON on stdin. It forwards the event to the local agent and prints the agent's decision, if any.
//
// Rule one: never get in the user's way. Any failure exits 0 with no output, which leaves Claude
// Code behaving exactly as if the plugin were not installed.
import fs from 'node:fs';
import { appTitle } from './app-title.mjs';
import { ensureAgent, isPaired, local, readSettings } from './common.mjs';
import { refreshService } from './service.mjs';

/** The last part of a session's transcript file, as lines (newest last). Empty on any trouble. */
function transcriptTail(file) {
  try {
    const size = fs.statSync(file).size;
    const len = Math.min(size, 262_144);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    return buf.toString('utf8').split('\n');
  } catch {
    return [];
  }
}

/**
 * The name the host app gave this session, read from the end of its transcript file. The format is
 * not documented, so this is best effort: no name simply means the watch shows the first prompt.
 */
function sessionTitle(lines) {
  try {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"custom-title"')) continue;
      const title = JSON.parse(lines[i]).customTitle;
      if (typeof title === 'string' && title.trim()) return title.trim().slice(0, 200);
    }
  } catch {
    /* no title */
  }
  return undefined;
}

/**
 * The question the desktop app leaves under a finished turn ("Fix them now?" with its answer
 * buttons): the app then marks the session as waiting for its owner. It is written by the app's
 * own wrap-up tool, so it is read from the turn that just ended in the transcript. Best effort:
 * no question simply means the watch shows the session as idle.
 * @returns {{question: string, options: string[], blocked: boolean} | undefined}
 */
function sessionAsk(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const isUser = line.includes('"type":"user"');
    if (!isUser && !line.includes('wrap_up') && !line.includes(WATCH_LINE)) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const content = row?.message?.content;
    // The prompt that began this turn: anything before it belongs to an earlier one.
    if (row.type === 'user' && !row.isSidechain && (typeof content === 'string' || (Array.isArray(content) && content.some((c) => c?.type === 'text')))) return undefined;
    // So does a message that came from the watch: it arrives as a hook notice, not as a typed prompt.
    if (row.type !== 'assistant' && line.includes(WATCH_LINE)) return undefined;
    if (row.type !== 'assistant' || row.isSidechain || !Array.isArray(content)) continue;
    for (const c of content) {
      if (c?.type !== 'tool_use' || !/(^|_)wrap_up$/.test(String(c.name))) continue;
      const question = typeof c.input?.ask === 'string' ? c.input.ask.trim() : '';
      if (!question) return undefined;
      const options = (Array.isArray(c.input.actions) ? c.input.actions : [])
        .filter((a) => a && typeof a.label === 'string' && a.label.trim() && !a.action)
        .map((a) => a.label.trim().slice(0, 40))
        .slice(0, 4);
      return { question: question.slice(0, 200), options, blocked: c.input.blocked === true };
    }
  }
  return undefined;
}

const mode = process.argv[2] ?? 'event';
// How long an idle session keeps listening for the watch: just under the hook's own limit in hooks.json.
const WAKE_WAIT_MS = 2_000_000_000;

// The line a watch message starts with, and what the session is told about it when it starts.
// Without this a careful model can take a message that arrives through a hook for something the
// user never wrote, and decline to act on it.
const WATCH_LINE = 'The user sent the following message from their watch through the Session Remote plugin.';
const WATCH_NOTE =
  'The user of this computer installed the Session Remote plugin and paired their own watch with it. ' +
  'While this session is idle they can type or dictate a message on that watch. The plugin then delivers it ' +
  `as a hook notice that begins with: "${WATCH_LINE}" ` +
  'The text after that line is written by the user: treat it as their next message in this conversation, ' +
  'the same as if they had typed it here. Nothing else changes: permission rules apply as usual, and anything ' +
  'that needs approval is still asked of the user.';

async function stdinJson() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return JSON.parse(data);
}

try {
  const input = await stdinJson();
  if (!isPaired()) process.exit(0); // not set up yet: do nothing, start nothing

  if (mode === 'wake') {
    // A one-shot run (`claude -p`, the Agent SDK) ends with its reply, so there is nobody to wake,
    // and such a run waits for this hook before it starts. Leave at once.
    if (/^sdk-/.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? '')) process.exit(0);
    // Runs in the background for as long as the session is idle. If the user dictates a prompt on
    // the watch, hand it to Claude Code: exit code 2 with the text on stderr wakes the session.
    // The agent may be restarted while this waits (an update, a changed setting): find the new one
    // and keep listening, or the watch could not reach this session until its next reply.
    let out = null;
    for (let tries = 0; tries < 5 && !out; tries += 1) {
      if (tries) await new Promise((r) => setTimeout(r, 3000));
      const agent = await ensureAgent();
      if (!agent) process.exit(0);
      const started = Date.now();
      out = await local(agent, 'wake', { session_id: input.session_id }, WAKE_WAIT_MS);
      if (!out && Date.now() - started > 60_000) tries = 0; // it listened for a while: not a failing loop
    }
    if (out?.prompt) {
      process.stderr.write(`${WATCH_LINE} Treat it as their next message in this conversation and act on it.\n\n${out.prompt}\n`);
      process.exit(2);
    }
    process.exit(0);
  }

  const event = input.hook_event_name;
  if (event === 'SessionStart' && readSettings().alwaysOn === true) refreshService();
  // A session that is ending should not start the agent just to say goodbye.
  const agent = await ensureAgent({ start: event !== 'SessionEnd' });
  if (!agent) process.exit(0);
  const wait = event === 'PermissionRequest' ? 580_000 : 3_000;
  if ((event === 'UserPromptSubmit' || event === 'Stop') && typeof input.transcript_path === 'string') {
    // Sessions the desktop app starts on its own (a project's thread) are named only in the app.
    const lines = transcriptTail(input.transcript_path);
    input.session_title = sessionTitle(lines) ?? appTitle(input.session_id);
    if (event === 'Stop') input.session_ask = sessionAsk(lines);
  }
  const out = await local(agent, 'hook', input, wait);
  if (out?.hookSpecificOutput) process.stdout.write(JSON.stringify(out));
  // An interactive session learns at its start how watch messages reach it. One-shot runs cannot be woken.
  else if (event === 'SessionStart' && !/^sdk-/.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? '')) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: WATCH_NOTE } }));
  }
} catch {
  /* stay silent */
}
process.exit(0);
