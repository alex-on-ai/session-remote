// Append-only audit trail (who paired, who approved what). No prompt or reply content.
import fs from 'node:fs';
import path from 'node:path';

export function makeAudit(file, now = Date.now) {
  return function audit(event, data = {}) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, JSON.stringify({ ts: new Date(now()).toISOString(), event, ...data }) + '\n', { mode: 0o600 });
    } catch {
      /* auditing must never break a request */
    }
  };
}
