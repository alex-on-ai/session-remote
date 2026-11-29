// Speech to text for voice messages recorded on the watch. The audio never leaves this computer:
// it is written to a private temp folder, handed to a local command, and deleted.
// config.transcribe = { command: ["mlx_whisper", "{file}", "--output-dir", "{dir}", "--output-format", "txt", ...] }
// The command must write the text to {dir}/<file name without extension>.txt or print it on stdout.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpError } from './core.js';

export const MAX_AUDIO_BYTES = 200 * 1024;

/** @returns {((audio: Buffer) => Promise<string>) | null} null when no command is configured */
export function makeTranscriber(cfg, { timeoutMs = 120_000, env = process.env } = {}) {
  const command = cfg?.command;
  if (!Array.isArray(command) || !command.length || !command.every((a) => typeof a === 'string')) return null;
  let queue = Promise.resolve();
  const run = (audio) =>
    new Promise((resolve, reject) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-voice-'));
      const file = path.join(dir, 'voice.m4a');
      const done = (err, text) => {
        fs.rmSync(dir, { recursive: true, force: true });
        if (err) reject(err);
        else resolve(text);
      };
      try {
        fs.writeFileSync(file, audio, { mode: 0o600 });
      } catch (err) {
        return done(err);
      }
      const [bin, ...args] = command.map((a) => a.replaceAll('{file}', file).replaceAll('{dir}', dir));
      const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'], env });
      let out = '';
      child.stdout.on('data', (c) => (out += c));
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.on('error', () => {
        clearTimeout(timer);
        done(new HttpError(503, 'transcriber_unavailable'));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) return done(new HttpError(503, 'transcription_failed'));
        let text = '';
        try {
          text = fs.readFileSync(path.join(dir, 'voice.txt'), 'utf8');
        } catch {
          text = out;
        }
        done(null, text.replace(/\s+/g, ' ').trim());
      });
    });
  // One at a time: speech models are heavy.
  return (audio) => {
    const next = queue.then(() => run(audio));
    queue = next.catch(() => {});
    return next;
  };
}
