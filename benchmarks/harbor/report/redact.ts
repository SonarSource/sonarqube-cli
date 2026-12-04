const REDACTED = '[redacted]';
const SECRET_PATTERNS = [
  /gh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sq[apu]_[0-9a-f]{40}\b/g,
  /AKIA[0-9A-Z]{16}\b/g,
  /sk-ant-[A-Za-z0-9_-]{10,}/g,
  /sk_live_[A-Za-z0-9]{10,}/g,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /cmVmdGtu[A-Za-z0-9]{40,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
];

export function redact<T>(value: T): T {
  if (typeof value === 'string')
    return SECRET_PATTERNS.reduce<string>(
      (result, pattern) => result.replace(pattern, REDACTED),
      value,
    ) as T;
  if (Array.isArray(value)) return value.map(redact) as T;
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)])) as T;
  return value;
}
