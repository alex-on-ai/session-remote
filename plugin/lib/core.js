// Small helpers shared by the SDK bridge and the plugin. No Claude Code or SDK code in here.

export const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export const SHORT_ENOUGH = 240;

/** Markdown to the plain text a notification or a one-line summary can show. */
export function plainText(md) {
  return String(md ?? '')
    .replace(/^\s*\|?[\s:|-]*-{3,}[\s:|-]*$/gm, ' ') // table and horizontal rules
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^(\s*)[-*+]\s+/gm, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\s*\|\s*/g, ' ');
}

/** Fallback when the model call fails: first sentences up to ~SHORT_ENOUGH chars. */
export function truncateSummary(text, max = SHORT_ENOUGH) {
  const flat = plainText(text.replace(/```[\s\S]*?```/g, ' [code] ')).replace(/\s+/g, ' ').trim();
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

/** The owner's one-tap replies for the watch: short, unique, at most eight. Null when none are set. */
export function cleanQuickReplies(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const v of list) {
    const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    if (t && !out.includes(t)) out.push(t);
  }
  return out.length ? out.slice(0, 8) : null;
}

/** A computer's name as the watch shows it. */
export function computerName(setting, hostname) {
  const pick = typeof setting === 'string' && setting.trim() ? setting.trim() : String(hostname ?? '').replace(/\.(local|lan|home)$/i, '');
  return pick.slice(0, 40) || 'Computer';
}
