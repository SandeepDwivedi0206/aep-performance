import { ValidationError } from './errors.js';

const SAFE_RUNTIME_PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /^\[?REDACTED\]?$/i,
  /^REDACTED_PLACEHOLDER$/i,
  /^\*{3}REDACTED\*{3}$/i,
  /^\[SECRET:[^\]]+\]$/,
  /^(?:true|false|null|undefined)$/i,
  /^__ENV\.[A-Za-z_][A-Za-z0-9_]*$/,
  /^process\.env(?:\.[A-Za-z_][A-Za-z0-9_]*|\[['"][^'"]+['"]\])$/,
  /^\$\{[^}]+\}$/,
  /^\{\{[^}]+\}\}$/,
  /^vuAuth\.[A-Za-z0-9_$.[\]'"]+$/,
  /^authState\.[A-Za-z0-9_$.[\]'"]+$/,
  /^vars\.get\([^)]+\)$/,
  /^__P\([^)]+\)$/,
];

function isSafePlaceholderValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return true;
  }
  return SAFE_RUNTIME_PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

const RAW_SECRET_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  {
    label: 'bearer_token',
    regex:
      /\bBearer\s+(?!\[REDACTED\]|REDACTED_PLACEHOLDER|\*{3}REDACTED\*{3}|\$\{|\{\{|__ENV\.|process\.env\.|vuAuth\.|authState\.|vars\.get\(|__P\()[A-Za-z0-9\-._~+/]{8,}=*/gi,
  },
  {
    label: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g,
  },
  {
    label: 'basic_auth',
    regex:
      /\bBasic\s+(?!\[REDACTED\]|REDACTED_PLACEHOLDER|\*{3}REDACTED\*{3}|\$\{|\{\{)[A-Za-z0-9+/]{8,}={0,2}/gi,
  },
  {
    label: 'pem_private_key',
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    label: 'aws_access_key',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
];

const PLAINTEXT_SECRET_ASSIGNMENT_REGEX =
  /(?<![A-Za-z0-9_-])(?:\\?["'])?(?:password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|private[_-]?key)(?:\\?["'])?\s*[:=]\s*(?:(?:\\?["'])([^"'\r\n]*)(?:\\?["'])|(\$\{[^}]+\}|\{\{[^}]+\}\}|[^"'\s&,;}[\]{\\]+))/gi;

/**
 * Pure, zero-dependency detector for raw/unredacted secrets in serialized text.
 * Ignores redaction placeholders and runtime variable accessors (`__ENV.*`, `process.env.*`,
 * `${...}`, `{{...}}`, `vuAuth.*`, `authState.*`, `vars.get(...)`, `__P(...)`).
 */
export function detectRawSecretsInText(text: string): string[] {
  if (!text) {
    return [];
  }

  const findings = new Set<string>();

  for (const pattern of RAW_SECRET_PATTERNS) {
    pattern.regex.lastIndex = 0;
    if (pattern.regex.test(text)) {
      findings.add(pattern.label);
    }
    pattern.regex.lastIndex = 0;
  }

  PLAINTEXT_SECRET_ASSIGNMENT_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAINTEXT_SECRET_ASSIGNMENT_REGEX.exec(text)) !== null) {
    const candidate = match[1] ?? match[2] ?? '';
    if (!isSafePlaceholderValue(candidate)) {
      findings.add('plaintext_secret_assignment');
      break;
    }
  }
  PLAINTEXT_SECRET_ASSIGNMENT_REGEX.lastIndex = 0;

  return Array.from(findings);
}

/**
 * Serializes `value` and throws a `ValidationError` with code detail
 * `UNREDACTED_SECRET_PERSISTENCE_BLOCKED` if any raw secret pattern is detected.
 */
export function assertNoRawSecretsInSerializedData(value: unknown, contextLabel: string): void {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  if (!serialized) {
    return;
  }

  const findings = detectRawSecretsInText(serialized);
  if (findings.length > 0) {
    throw new ValidationError(
      `UNREDACTED_SECRET_PERSISTENCE_BLOCKED: Refused to persist raw secret material in ${contextLabel} (matched: ${findings.join(', ')})`,
      {
        reasonCode: 'UNREDACTED_SECRET_PERSISTENCE_BLOCKED',
        contextLabel,
        matchedPatterns: findings,
      },
    );
  }
}
