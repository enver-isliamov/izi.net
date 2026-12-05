import crypto from 'crypto';

export type AuditLevel = 'info' | 'warn' | 'error';

export interface AuditEvent {
  event: string;
  level?: AuditLevel;
  trace_id?: string;
  [key: string]: unknown;
}

const SENSITIVE_KEYS = /password|privatekey|private_key|authorization|token|secret/i;

/** Short, stable hash for UUIDs so logs can be correlated without storing credentials. */
export function shortHash(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return `sha256:${crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 8)}`;
}

function redact(value: unknown, key = ''): unknown {
  if (SENSITIVE_KEYS.test(key)) return '[redacted]';
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  }
  return value;
}

/**
 * Structured JSON log line. All relay/cascade events should go through this
 * so a failed provision can be diagnosed from Docker logs alone.
 */
export function logEvent(event: string, fields: Record<string, unknown> = {}, level: AuditLevel = 'info'): void {
  const payload = {
    ts: new Date().toISOString(),
    level,
    event,
    ...redact(fields) as Record<string, unknown>,
  };
  const line = JSON.stringify(payload);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}
