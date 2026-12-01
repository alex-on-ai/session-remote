// Speech to text for voice messages recorded on the watch. The audio never leaves this computer:
// it is written to a private temp folder, handed to a local command, and deleted.
// config.transcribe = { command: ["mlx_whisper", "{file}", "--output-dir", "{dir}", "--output-format", "txt", ...] }
// The command must write the text to {dir}/<file name without extension>.txt or print it on stdout.
//
// Running the command loads the speech model for every message, which is most of the wait. When
// the command is Whisper and a `helper` script is given, the model is instead kept loaded in a
// helper process for a few minutes (see plugin/bin/speech-server.py); `warm()` starts loading it
// while the person is still talking. Any trouble with the helper falls back to the command.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpError } from './core.js';

export const MAX_AUDIO_BYTES = 200 * 1024;

/**
 * How to keep this command's model loaded: the Python it runs under and the model it names.
 * Null for anything that is not `mlx_whisper` or `whisper` installed as a Python script.
 * @returns {{python: string, kind: 'mlx' | 'whisper', model: string} | null}
 */
export function helperSpec(command) {
  const kind = { mlx_whisper: 'mlx', whisper: 'whisper' }[path.basename(command[0])];
  const at = command.indexOf('--model');
  const model = at >= 0 ? command[at + 1] : null;
  if (!kind || !model) return null;
  try {
    const fd = fs.openSync(command[0], 'r');
    const buf = Buffer.alloc(512);
    const len = fs.readSync(fd, buf, 0, 512, 0);
    fs.closeSync(fd);
    const python = /^#!\s*(\/\S*python[\d.]*)\s*$/.exec(buf.toString('utf8', 0, len).split('\n')[0])?.[1];
    return python ? { python, kind, model } : null;
  } catch {
    return null;
  }
}

/** The helper process: started on demand, stopped after `idleMs` without work. */
function makeHelper(spec, { helper, env, idleMs, loadMs, timeoutMs, log }) {
  let child = null;
  let ready = null;
  let idle = null;
  let seq = 0;
  let brokenUntil = 0;
  const pending = new Map();

  const stop = () => {
    clearTimeout(idle);
    child?.kill('SIGTERM');
  };
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(stop, idleMs);
    idle.unref?.();
  };
  const start = () => {
    if (ready) return ready;
    if (Date.now() < brokenUntil) return Promise.reject(new Error('helper_unavailable'));
    const c = spawn(spec.python, [helper, spec.kind, spec.model], { stdio: ['pipe', 'pipe', 'ignore'], env });
    const began = Date.now();
    let loaded = false;
    let buf = '';
    child = c;
    c.stdin.on('error', () => {});
    const mine = new Promise((resolve, reject) => {
      const loadTimer = setTimeout(() => c.kill('SIGKILL'), loadMs);
      let over = false;
      const gone = () => {
        if (over) return;
        over = true;
        clearTimeout(loadTimer);
        if (child === c) {
          child = null;
          ready = null;
        }
        // One that never loads (a missing package, a model that cannot be fetched) is not retried at once.
        if (!loaded) brokenUntil = Date.now() + 10 * 60 * 1000;
        for (const p of pending.values()) p.reject(new Error('helper_gone'));
        pending.clear();
        reject(new Error('helper_gone'));
      };
      c.on('error', gone);
      c.on('close', gone);
      c.stdout.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          let msg;
          try {
            msg = JSON.parse(buf.slice(0, i));
          } catch {
            msg = null;
          }
          buf = buf.slice(i + 1);
          if (msg?.ready) {
            loaded = true;
            clearTimeout(loadTimer);
            log(`speech model loaded in ${Date.now() - began} ms`);
            resolve(c);
          } else if (msg && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (typeof msg.text === 'string') p.resolve(msg.text);
            else p.reject(new Error('helper_failed'));
          }
        }
      });
    });
    mine.catch(() => {});
    ready = mine;
    touch();
    return mine;
  };

  return {
    warm() {
      start().then(touch, () => {});
    },
    async run(file) {
      const c = await start();
      touch();
      const id = ++seq;
      const text = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      // No answer in time: the helper is stuck. Stop it; the caller runs the command instead.
      const timer = setTimeout(() => c.kill('SIGKILL'), timeoutMs);
      c.stdin.write(`${JSON.stringify({ id, file })}\n`);
      try {
        return await text;
      } finally {
        clearTimeout(timer);
        touch();
      }
    },
  };
}

/**
 * @returns {(((audio: Buffer) => Promise<string>) & {warm: () => void}) | null} null when no command is configured
 */
export function makeTranscriber(cfg, { timeoutMs = 120_000, env = process.env, helper = null, idleMs = 10 * 60 * 1000, loadMs = 120_000, log = () => {} } = {}) {
  const command = cfg?.command;
  if (!Array.isArray(command) || !command.length || !command.every((a) => typeof a === 'string')) return null;
  const spec = helper ? helperSpec(command) : null;
  const warmModel = spec ? makeHelper(spec, { helper, env, idleMs, loadMs, timeoutMs, log }) : null;
  let queue = Promise.resolve();

  const runCommand = (file, dir) =>
    new Promise((resolve, reject) => {
      const [bin, ...args] = command.map((a) => a.replaceAll('{file}', file).replaceAll('{dir}', dir));
      const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'], env });
      let out = '';
      child.stdout.on('data', (c) => (out += c));
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.on('error', () => {
        clearTimeout(timer);
        reject(new HttpError(503, 'transcriber_unavailable'));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) return reject(new HttpError(503, 'transcription_failed'));
        try {
          resolve(fs.readFileSync(path.join(dir, 'voice.txt'), 'utf8'));
        } catch {
          resolve(out);
        }
      });
    });

  const run = async (audio) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-voice-'));
    const file = path.join(dir, 'voice.m4a');
    try {
      fs.writeFileSync(file, audio, { mode: 0o600 });
      let text = null;
      if (warmModel) {
        try {
          text = await warmModel.run(file);
        } catch {
          log('speech helper did not answer, running the command instead');
        }
      }
      text ??= await runCommand(file, dir);
      return text.replace(/\s+/g, ' ').trim();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  // One at a time: speech models are heavy.
  const transcribe = (audio) => {
    const next = queue.then(() => run(audio));
    queue = next.catch(() => {});
    return next;
  };
  /** A recording has begun: have the model loaded by the time it arrives. */
  transcribe.warm = () => warmModel?.warm();
  return transcribe;
}
