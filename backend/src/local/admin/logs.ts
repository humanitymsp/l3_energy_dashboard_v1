// In-memory log ring buffer for the admin console.
//
// Without this an operator has to SSH to the box and run `docker logs` to see
// why something failed - which defeats the point of having a console. The
// buffer is deliberately bounded and in-memory: logs are already persisted by
// Docker's json-file driver (capped in docker-compose.site.yml), this is just
// a live window onto them.
const MAX_ENTRIES = parseInt(process.env.ADMIN_LOG_BUFFER || '500');

export interface LogEntry {
  seq: number;
  at: string;
  level: string;
  service?: string;
  message: string;
  raw: string;
}

const buffer: LogEntry[] = [];
let sequence = 0;
let installed = false;

/** Values that must never be echoed back through the log viewer. */
function redact(line: string): string {
  return line.replace(
    /("(?:[a-z_]*(?:key|secret|password|token)[a-z_]*)"\s*:\s*")([^"]{4,})(")/gi,
    '$1[redacted]$3'
  );
}

function push(raw: string): void {
  const line = redact(raw.trimEnd());
  if (!line) return;

  let level = 'INFO';
  let service: string | undefined;
  let message = line;

  // The app logs structured JSON; fall back to raw text for anything else
  // (nodemon, node warnings, library output).
  if (line.startsWith('{')) {
    try {
      const parsed = JSON.parse(line);
      level = parsed.level || 'INFO';
      service = parsed.service;
      message = parsed.message || line;
    } catch {
      /* not JSON after all */
    }
  } else if (/error/i.test(line)) {
    level = 'ERROR';
  } else if (/warn/i.test(line)) {
    level = 'WARN';
  }

  buffer.push({ seq: ++sequence, at: new Date().toISOString(), level, service, message, raw: line });
  if (buffer.length > MAX_ENTRIES) {
    buffer.splice(0, buffer.length - MAX_ENTRIES);
  }
}

/**
 * Tee stdout/stderr into the buffer. Called once at startup.
 *
 * Writes still go to the real stream, so Docker's log driver is unaffected -
 * this only adds a copy.
 */
export function installLogCapture(): void {
  if (installed) return;
  installed = true;

  for (const stream of [process.stdout, process.stderr] as const) {
    const original = stream.write.bind(stream);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (stream as any).write = (chunk: any, encoding?: any, callback?: any) => {
      try {
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        for (const line of text.split('\n')) {
          push(line);
        }
      } catch {
        /* capture must never break logging itself */
      }
      return original(chunk, encoding, callback);
    };
  }
}

export function getLogs(options: { level?: string; limit?: number; since?: number } = {}): LogEntry[] {
  const limit = Math.min(options.limit ?? 200, MAX_ENTRIES);
  let entries = buffer;

  if (options.since) {
    entries = entries.filter((entry) => entry.seq > options.since!);
  }
  if (options.level && options.level !== 'ALL') {
    const wanted =
      options.level === 'WARN' ? ['WARN', 'ERROR'] : options.level === 'ERROR' ? ['ERROR'] : null;
    if (wanted) {
      entries = entries.filter((entry) => wanted.includes(entry.level.toUpperCase()));
    }
  }

  return entries.slice(-limit);
}

export function getLogCounts(): { errors: number; warnings: number; total: number } {
  return {
    errors: buffer.filter((e) => e.level.toUpperCase() === 'ERROR').length,
    warnings: buffer.filter((e) => e.level.toUpperCase() === 'WARN').length,
    total: buffer.length,
  };
}
