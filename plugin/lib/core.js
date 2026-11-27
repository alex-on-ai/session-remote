// Small helpers shared by the SDK bridge and the plugin. No Claude Code or SDK code in here.

export const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export const SHORT_ENOUGH = 240;

/** Fallback when the model call fails: first sentences up to ~SHORT_ENOUGH chars. */
export function truncateSummary(text, max = SHORT_ENOUGH) {
  const flat = text.replace(/```[\s\S]*?```/g, ' [code] ').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const sentences = flat.match(/[^.!?]+[.!?]+(\s|$)/g) ?? [];
  let out = '';
  for (const s of sentences.slice(0, 3)) {
    if ((out + s).length > max) break;
    out += s;
  }
  return (out.trim() || flat.slice(0, max - 1).trim()) + (out ? '' : '…');
}

/** Tools whose calls leave the machine: always confirmed on the watch, even if a settings rule allows them. */
export const DEFAULT_CONFIRM_PATTERN =
  '^mcp__.*(send|post|reply|forward|publish|schedule|invite|share|create|update|delete|trash|upload|write)';

export class HttpError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** Flatten an Anthropic message `content` into plain text (text blocks only). */
export function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/** One-line description of a tool call for a small screen. */
export function briefTool(name, input = {}) {
  const v =
    input.command ?? input.file_path ?? input.path ?? input.url ?? input.pattern ?? input.query ??
    input.description ?? input.prompt ?? input.text ?? input.message ?? input.body;
  if (typeof v === 'string' && v) return clip(v.replace(/\s+/g, ' '), 300);
  const json = JSON.stringify(input);
  return json === '{}' ? '' : clip(json, 300);
}
