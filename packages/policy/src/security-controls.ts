import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { chmod } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import {
  PolicyViolationError,
  ValidationError,
  atomicWriteFile,
  atomicWriteJson,
  safeReadText,
  withFileLock,
  type CredentialAvailabilityResult,
  type SecretReference,
} from '@ape/shared';

export const REDACTED_PLACEHOLDER = '[REDACTED]' as const;

const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'fd00:ec2::254',
  'instance-data',
]);

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'www-authenticate',
  'proxy-authenticate',
  'cookie',
  'set-cookie',
  'set-cookie2',
  'x-api-key',
  'api-key',
  'apikey',
  'x-auth-token',
  'x-access-token',
  'x-refresh-token',
  'x-id-token',
  'x-okta-session-id',
  'x-csrf-token',
  'x-xsrf-token',
  'csrf-token',
  'x-secret-key',
  'x-session-token',
  'x-amz-security-token',
]);

const SENSITIVE_FIELD_NAMES = new Set([
  'password',
  'passwd',
  'pwd',
  'secret',
  'client_secret',
  'clientsecret',
  'api_key',
  'apikey',
  'token',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'id_token',
  'idtoken',
  'id_token_hint',
  'session_token',
  'code_verifier',
  'authorization_code',
  'samlresponse',
  'samlrequest',
  'client_assertion',
  'otp',
  'totp',
  'mfa_code',
  'authorization',
  'cookie',
  'set-cookie',
  'session',
  'sessionid',
  'session_id',
  'jwt',
  'private_key',
  'privatekey',
  'csrf',
  'csrf_token',
  'csrftoken',
  'credit_card',
  'card_number',
  'cvv',
  'ssn',
]);

const INLINE_SECRET_REGEX =
  /(?<![A-Za-z0-9_-])((?:\\?["'])?(?:password|passwd|secret|api[_-]?key|access[_-]?token)(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)([^"'\s&,;}\\]+)(\\?["'])?/gi;

function isSafeNonSecretValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return true;
  }
  if (trimmed === REDACTED_PLACEHOLDER || trimmed.toUpperCase() === '[REDACTED]') {
    return true;
  }
  // Safe runtime environment variable or template lookups (k6 __ENV, Node process.env, JMeter ${__P(...)}, template vars)
  if (
    /^__ENV\.[A-Za-z_][A-Za-z0-9_]*$/i.test(trimmed) ||
    /^process\.env(?:\.[A-Za-z_][A-Za-z0-9_]*|\[['"][^'"]+['"]\])$/i.test(trimmed) ||
    /^\$\{[^}]+\}?$/.test(trimmed) ||
    /^\{\{[^}]+\}?\}?$/.test(trimmed) ||
    /^vuAuth\.[A-Za-z0-9_$.[\]'"]+$/.test(trimmed) ||
    /^authState\.[A-Za-z0-9_$.[\]'"]+$/.test(trimmed) ||
    /^__P\([^)]+\)$/.test(trimmed) ||
    /^vars\.get\([^)]+\)$/.test(trimmed)
  ) {
    return true;
  }
  // Safe JS expressions, property reads, or lambda parameters (e.g. body?.['access_token'], (v), vars.token)
  if (
    trimmed.startsWith('(') ||
    trimmed.startsWith('body?.') ||
    trimmed.startsWith('body.') ||
    trimmed.startsWith('res.') ||
    trimmed.startsWith('vars.') ||
    trimmed.startsWith('Boolean(')
  ) {
    return true;
  }
  return false;
}

function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

const SECRET_VALUE_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  {
    label: 'bearer_token',
    regex:
      /(?:(?<=\bAuthorization\s*[:=]\s*["']?)Bearer\s+(?!realm=|token\b)[A-Za-z0-9\-._~+/]{6,}=*|\bBearer\s+(?!realm=)(?=[A-Za-z0-9\-._~+/=]{8,})(?=[A-Za-z0-9\-._~+/=]*[0-9._~+/=-])[A-Za-z0-9\-._~+/]+=*)/gi,
  },
  { label: 'basic_auth', regex: /\bBasic\s+[A-Za-z0-9+/]{8,}={0,2}/gi },
  { label: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g },
  { label: 'aws_access_key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  {
    label: 'pem_private_key',
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
];

export interface TargetUrlValidationResult {
  readonly allowed: boolean;
  readonly normalizedUrl?: string;
  readonly hostname?: string;
  readonly reason?: string;
  readonly blockedBySsrf?: boolean;
}

/**
 * Normalizes obfuscated IPv4 notations (decimal, hex, octal, shorthand) to dotted quad if applicable.
 */
export function tryParseObfuscatedIpv4(host: string): string | null {
  const cleaned = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!cleaned) {
    return null;
  }

  // IPv4-mapped IPv6 like ::ffff:127.0.0.1 or ::ffff:7f00:1
  if (cleaned.startsWith('::ffff:')) {
    const rest = cleaned.slice('::ffff:'.length);
    if (isIP(rest) === 4) {
      return rest;
    }
    const hexParts = rest.split(':');
    if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
      const hi = Number.parseInt(hexParts[0] ?? '0', 16);
      const lo = Number.parseInt(hexParts[1] ?? '0', 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }

  // Single 32-bit integer or hex/octal IPv4 (e.g., 2130706433 or 0x7f000001)
  if (/^(?:0x[0-9a-f]+|0[0-7]+|[0-9]+)$/.test(cleaned)) {
    const num = cleaned.startsWith('0x')
      ? Number.parseInt(cleaned.slice(2), 16)
      : cleaned.startsWith('0') && cleaned.length > 1
        ? Number.parseInt(cleaned, 8)
        : Number.parseInt(cleaned, 10);
    if (Number.isInteger(num) && num >= 0 && num <= 0xffffffff) {
      return `${(num >>> 24) & 0xff}.${(num >>> 16) & 0xff}.${(num >>> 8) & 0xff}.${num & 0xff}`;
    }
    return null;
  }

  const parts = cleaned.split('.');
  if (
    parts.length >= 2 &&
    parts.length <= 4 &&
    parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]+|[0-9]+)$/.test(p))
  ) {
    const parsedParts: number[] = [];
    for (const part of parts) {
      const val = part.startsWith('0x')
        ? Number.parseInt(part.slice(2), 16)
        : part.startsWith('0') && part.length > 1
          ? Number.parseInt(part, 8)
          : Number.parseInt(part, 10);
      if (!Number.isInteger(val) || val < 0) {
        return null;
      }
      parsedParts.push(val);
    }
    if (parsedParts.length === 4 && parsedParts.every((n) => n <= 255)) {
      return parsedParts.join('.');
    }
    // POSIX shorthand (e.g., 127.1 -> 127.0.0.1)
    let addr = 0;
    for (let i = 0; i < parsedParts.length - 1; i++) {
      const octet = parsedParts[i] ?? 0;
      if (octet > 255) {
        return null;
      }
      addr |= octet << (24 - i * 8);
    }
    const last = parsedParts[parsedParts.length - 1] ?? 0;
    const maxLast = 2 ** (8 * (5 - parsedParts.length)) - 1;
    if (last > maxLast) {
      return null;
    }
    addr = (addr | last) >>> 0;
    return `${(addr >>> 24) & 0xff}.${(addr >>> 16) & 0xff}.${(addr >>> 8) & 0xff}.${addr & 0xff}`;
  }

  return null;
}

export function isCloudMetadataHost(hostname: string): boolean {
  const lower = normalizeHostname(hostname);
  if (!lower) {
    return false;
  }
  if (CLOUD_METADATA_HOSTS.has(lower) || lower.endsWith('.google.internal')) {
    return true;
  }
  const canonicalIpv4 = tryParseObfuscatedIpv4(lower);
  if (canonicalIpv4 && CLOUD_METADATA_HOSTS.has(canonicalIpv4)) {
    return true;
  }
  return false;
}

export function isLinkLocalAddress(hostname: string): boolean {
  const lower = normalizeHostname(hostname);
  if (!lower) {
    return false;
  }
  if (
    lower.startsWith('fe80:') ||
    lower.startsWith('fe8') ||
    lower.startsWith('fe9') ||
    lower.startsWith('fea') ||
    lower.startsWith('feb')
  ) {
    if (isIP(lower) === 6 || lower.includes(':')) {
      return true;
    }
  }
  const ipv4 = tryParseObfuscatedIpv4(lower);
  if (ipv4) {
    const [a, b] = ipv4.split('.').map((n) => Number.parseInt(n, 10));
    if (a === 169 && b === 254) {
      return true;
    }
  }
  return false;
}

export function isLoopbackAddress(hostname: string): boolean {
  const lower = normalizeHostname(hostname);
  if (!lower) {
    return false;
  }
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower === '::1') {
    return true;
  }
  const ipv4 = tryParseObfuscatedIpv4(lower);
  if (ipv4) {
    const [a] = ipv4.split('.').map((n) => Number.parseInt(n, 10));
    return a === 127;
  }
  return false;
}

export function isPrivateOrReservedHost(hostname: string): boolean {
  const lower = normalizeHostname(hostname);
  if (!lower) {
    return true;
  }
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower === '0.0.0.0') {
    return true;
  }
  if (
    lower === '::1' ||
    lower === '::' ||
    isLinkLocalAddress(lower) ||
    ((lower.startsWith('fc') || lower.startsWith('fd')) && lower.includes(':'))
  ) {
    return true;
  }

  const ipv4 = tryParseObfuscatedIpv4(lower);
  if (ipv4) {
    const octets = ipv4.split('.').map((n) => Number.parseInt(n, 10));
    const [a, b] = octets;
    if (a === undefined || b === undefined) {
      return true;
    }
    if (a === 0 || a === 10 || a === 127) {
      return true;
    }
    if (a === 169 && b === 254) {
      return true;
    }
    if (a === 172 && b >= 16 && b <= 31) {
      return true;
    }
    if (a === 192 && b === 168) {
      return true;
    }
    if (a === 100 && b >= 64 && b <= 127) {
      return true;
    }
  }

  return false;
}

export interface DnsResolvedAddress {
  readonly address: string;
  readonly family: number;
}

export type DnsResolverFn = (hostname: string) => Promise<readonly DnsResolvedAddress[]>;

export const defaultDnsResolver: DnsResolverFn = async (hostname: string) => {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family }));
};

/**
 * Validates target URL safety against SSRF, forbidden schemes, credential embedding,
 * cloud metadata hosts, link-local addresses, obfuscated IP encodings, ports, and domain allowlists.
 */
export function validateTargetUrlSafety(
  rawUrl: string,
  allowedDomains: readonly string[],
  allowedPorts?: readonly number[],
): TargetUrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { allowed: false, reason: 'Target URL is empty', blockedBySsrf: true };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, reason: `Malformed URL "${rawUrl}"`, blockedBySsrf: true };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      allowed: false,
      reason: `Disallowed URL scheme "${parsed.protocol}" (only http: and https: are permitted)`,
      blockedBySsrf: true,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      allowed: false,
      reason: 'Embedded credentials in URL are prohibited',
      blockedBySsrf: true,
    };
  }

  if (allowedPorts && allowedPorts.length > 0) {
    const effectivePort = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
    if (!allowedPorts.includes(effectivePort)) {
      return {
        allowed: false,
        hostname: normalizeHostname(parsed.hostname),
        reason: `Target port ${effectivePort} is not in the authorized port list [${allowedPorts.join(', ')}]`,
        blockedBySsrf: false,
      };
    }
  }

  // Inspect raw authority host BEFORE WHATWG URL normalization to catch obfuscated IPv4 (0x7f000001, 2130706433, 0177.0.0.1)
  const rawAuthorityMatch = /^https?:\/\/([^/?#]+)/i.exec(trimmed);
  const rawAuthority = rawAuthorityMatch?.[1] ?? '';
  const rawHostPort = rawAuthority.includes('@')
    ? rawAuthority.slice(rawAuthority.lastIndexOf('@') + 1)
    : rawAuthority;
  const rawHostOnly = normalizeHostname(
    rawHostPort.startsWith('[')
      ? rawHostPort.slice(1, rawHostPort.indexOf(']'))
      : (rawHostPort.split(':')[0] ?? ''),
  );

  const hostname = normalizeHostname(parsed.hostname);

  // Cloud metadata and link-local endpoints are ALWAYS blocked, regardless of allowlist.
  if (
    isCloudMetadataHost(hostname) ||
    isCloudMetadataHost(rawHostOnly) ||
    isLinkLocalAddress(hostname) ||
    isLinkLocalAddress(rawHostOnly)
  ) {
    return {
      allowed: false,
      hostname,
      reason: `SSRF protection blocked cloud metadata or link-local endpoint "${hostname}"`,
      blockedBySsrf: true,
    };
  }

  // Detect obfuscated IP encodings (e.g., 0x7f000001, 2130706433, 0177.0.0.1, 127.1)
  const canonicalIpv4 = tryParseObfuscatedIpv4(rawHostOnly) ?? tryParseObfuscatedIpv4(hostname);
  const effectiveHost = canonicalIpv4 ?? hostname;
  const hostWasObfuscated =
    canonicalIpv4 !== null &&
    rawHostOnly !== '' &&
    canonicalIpv4 !== rawHostOnly &&
    !rawHostOnly.startsWith('::ffff:');
  if (hostWasObfuscated) {
    return {
      allowed: false,
      hostname: effectiveHost,
      reason: `SSRF protection blocked obfuscated IP address "${rawHostOnly}" (resolves to ${canonicalIpv4})`,
      blockedBySsrf: true,
    };
  }

  const normalizedAllowed = allowedDomains
    .map((d) => normalizeHostname(d))
    .filter((d) => d.length > 0);

  const matchesExplicitAllowlist = normalizedAllowed.some((pattern) => {
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      return suffix.length > 0 && effectiveHost.endsWith(`.${suffix}`) && effectiveHost !== suffix;
    }
    return effectiveHost === pattern || hostname === pattern;
  });

  if (isPrivateOrReservedHost(effectiveHost) && !matchesExplicitAllowlist) {
    return {
      allowed: false,
      hostname: effectiveHost,
      reason: `SSRF protection blocked private/loopback/reserved host "${effectiveHost}" not explicitly allowlisted`,
      blockedBySsrf: true,
    };
  }

  if (!matchesExplicitAllowlist) {
    return {
      allowed: false,
      hostname: effectiveHost,
      reason: `Target host "${effectiveHost}" is not in the authorized domain allowlist`,
      blockedBySsrf: false,
    };
  }

  return {
    allowed: true,
    normalizedUrl: parsed.toString(),
    hostname: effectiveHost,
    blockedBySsrf: false,
  };
}

/**
 * Performs full target URL validation PLUS live DNS resolution verification to prevent
 * DNS rebinding and hostnames resolving to unauthorized private, loopback, link-local,
 * or cloud metadata IP addresses. Fails closed on unresolvable or disallowed targets.
 */
export async function validateTargetUrlWithDns(
  rawUrl: string,
  allowedDomains: readonly string[],
  options: {
    readonly dnsResolver?: DnsResolverFn;
    readonly allowedPorts?: readonly number[];
  } = {},
): Promise<TargetUrlValidationResult & { readonly resolvedAddresses?: readonly string[] }> {
  const syncResult = validateTargetUrlSafety(rawUrl, allowedDomains, options.allowedPorts);
  if (!syncResult.allowed || !syncResult.hostname) {
    return syncResult;
  }

  const hostname = normalizeHostname(syncResult.hostname);
  // IP literals were already verified strictly by validateTargetUrlSafety
  if (isIP(hostname) !== 0) {
    return { ...syncResult, resolvedAddresses: [hostname] };
  }

  const normalizedAllowed = new Set(
    allowedDomains.map((d) => normalizeHostname(d)).filter((d) => d.length > 0),
  );
  const resolver = options.dnsResolver ?? defaultDnsResolver;

  let records: readonly DnsResolvedAddress[];
  try {
    records = await resolver(hostname);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      allowed: false,
      hostname,
      reason: `SSRF protection failed closed: DNS resolution for "${hostname}" failed (${detail})`,
      blockedBySsrf: true,
    };
  }

  if (!records || records.length === 0) {
    return {
      allowed: false,
      hostname,
      reason: `SSRF protection failed closed: DNS resolution for "${hostname}" returned no addresses`,
      blockedBySsrf: true,
    };
  }

  const resolvedAddresses: string[] = [];
  const isLocalhostName = hostname === 'localhost' || hostname.endsWith('.localhost');

  for (const rec of records) {
    const rawAddr = normalizeHostname(rec.address);
    const canonicalAddr = tryParseObfuscatedIpv4(rawAddr) ?? rawAddr;
    resolvedAddresses.push(canonicalAddr);

    if (isCloudMetadataHost(canonicalAddr) || isLinkLocalAddress(canonicalAddr)) {
      return {
        allowed: false,
        hostname,
        resolvedAddresses,
        reason: `SSRF protection blocked "${hostname}": resolved to forbidden cloud metadata or link-local IP "${canonicalAddr}"`,
        blockedBySsrf: true,
      };
    }

    if (isPrivateOrReservedHost(canonicalAddr)) {
      const loopbackExplicitlyAuthorized =
        isLoopbackAddress(canonicalAddr) &&
        (isLocalhostName ||
          normalizedAllowed.has(canonicalAddr) ||
          normalizedAllowed.has('127.0.0.1') ||
          normalizedAllowed.has('::1'));
      const ipExplicitlyAuthorized = normalizedAllowed.has(canonicalAddr);

      if (!loopbackExplicitlyAuthorized && !ipExplicitlyAuthorized) {
        return {
          allowed: false,
          hostname,
          resolvedAddresses,
          reason: `SSRF protection blocked "${hostname}": DNS resolved to unauthorized private/reserved IP "${canonicalAddr}"`,
          blockedBySsrf: true,
        };
      }
    }
  }

  return {
    ...syncResult,
    resolvedAddresses,
  };
}

export interface OriginSafetyValidationResult {
  readonly safe: boolean;
  readonly origin?: string;
  readonly reason?: string;
}

/**
 * Validates exact origin (scheme + host[:port]) safety: blocks SSRF/metadata hosts,
 * embedded credentials, obfuscated IPv4, scheme downgrades (`https:` -> `http:`),
 * and verifies against allowed origins or allowed domains.
 */
export function validateOriginSafety(
  rawUrl: string,
  allowedOrigins: readonly string[],
  allowedDomains: readonly string[],
): OriginSafetyValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { safe: false, reason: 'Target URL is empty' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { safe: false, reason: `Malformed URL "${rawUrl}"` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      safe: false,
      reason: `Disallowed URL scheme "${parsed.protocol}" (only http: and https: are permitted)`,
    };
  }

  if (parsed.username || parsed.password) {
    return { safe: false, reason: 'Embedded credentials in URL are prohibited' };
  }

  const origin = parsed.origin.toLowerCase();
  const hostname = normalizeHostname(parsed.hostname);

  // Extract hostnames from allowedOrigins so SSRF/metadata/obfuscated checks run cleanly
  const parsedAllowedOrigins: URL[] = [];
  const originHosts: string[] = [];
  for (const entry of allowedOrigins) {
    try {
      const u = new URL(entry.trim());
      parsedAllowedOrigins.push(u);
      originHosts.push(normalizeHostname(u.hostname));
    } catch {
      // Ignore malformed origin allowlist entries
    }
  }

  // Run baseline SSRF / metadata / obfuscated IPv4 check
  const combinedDomains = Array.from(new Set([...allowedDomains, ...originHosts]));
  const baselineCheck = validateTargetUrlSafety(trimmed, combinedDomains);
  if (baselineCheck.blockedBySsrf) {
    return {
      safe: false,
      origin,
      reason: baselineCheck.reason ?? `SSRF protection blocked origin "${origin}"`,
    };
  }

  // Block scheme downgrade (https: -> http:) for any host that is allowlisted over https:
  if (parsed.protocol === 'http:') {
    const httpsRequired = parsedAllowedOrigins.some(
      (allowed) =>
        allowed.protocol === 'https:' && normalizeHostname(allowed.hostname) === hostname,
    );
    if (httpsRequired) {
      return {
        safe: false,
        origin,
        reason: `Scheme downgrade blocked: "${origin}" attempts http: for an https:-only origin`,
      };
    }
  }

  // Exact origin match (scheme + host[:port])
  const matchesExactOrigin = parsedAllowedOrigins.some(
    (allowed) => allowed.origin.toLowerCase() === origin,
  );
  if (matchesExactOrigin) {
    return { safe: true, origin };
  }

  // Fallback to allowedDomains when provided
  if (allowedDomains.length > 0) {
    const domainCheck = validateTargetUrlSafety(trimmed, allowedDomains);
    if (domainCheck.allowed) {
      return { safe: true, origin };
    }
    return {
      safe: false,
      origin,
      reason: domainCheck.reason ?? `Origin "${origin}" is not in allowedOrigins or allowedDomains`,
    };
  }

  return {
    safe: false,
    origin,
    reason: `Origin "${origin}" is not in allowedOrigins`,
  };
}

export interface RedactionResult<T> {
  readonly value: T;
  readonly redactedCount: number;
  readonly redactedFields: string[];
}

export function isSensitiveKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  if (SENSITIVE_HEADER_NAMES.has(normalized) || SENSITIVE_FIELD_NAMES.has(normalized)) {
    return true;
  }
  return /(?:password|passwd|secret|token|apikey|api_key|authorization|cookie|private_key|csrf|xsrf)/i.test(
    normalized,
  );
}

export function redactHeaders(
  headers: Record<string, string>,
): RedactionResult<Record<string, string>> {
  const sanitized: Record<string, string> = {};
  const redactedFields: string[] = [];

  for (const [k, v] of Object.entries(headers)) {
    if (isSensitiveKey(k)) {
      sanitized[k] = REDACTED_PLACEHOLDER;
      redactedFields.push(`header:${k.toLowerCase()}`);
    } else {
      const bodyResult = redactSensitiveText(v);
      sanitized[k] = bodyResult.value;
      if (bodyResult.redactedCount > 0) {
        redactedFields.push(`header_value:${k.toLowerCase()}`);
      }
    }
  }

  return {
    value: sanitized,
    redactedCount: redactedFields.length,
    redactedFields,
  };
}

export function redactUrl(rawUrl: string): RedactionResult<string> {
  try {
    const parsed = new URL(rawUrl);
    const redactedFields: string[] = [];
    if (parsed.username) {
      parsed.username = '';
      redactedFields.push('url:username');
    }
    if (parsed.password) {
      parsed.password = '';
      redactedFields.push('url:password');
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (isSensitiveKey(key)) {
        parsed.searchParams.set(key, REDACTED_PLACEHOLDER);
        redactedFields.push(`query:${key.toLowerCase()}`);
      } else {
        const val = parsed.searchParams.get(key) ?? '';
        const valRedacted = redactSensitiveText(val);
        if (valRedacted.redactedCount > 0) {
          parsed.searchParams.set(key, valRedacted.value);
          redactedFields.push(`query_value:${key.toLowerCase()}`);
        }
      }
    }
    if (parsed.hash && parsed.hash.length > 1) {
      const rawFragment = parsed.hash.slice(1);
      if (rawFragment.includes('=')) {
        const fragParams = new URLSearchParams(rawFragment);
        let fragChanged = false;
        for (const key of Array.from(fragParams.keys())) {
          if (isSensitiveKey(key)) {
            fragParams.set(key, REDACTED_PLACEHOLDER);
            redactedFields.push(`fragment:${key.toLowerCase()}`);
            fragChanged = true;
          } else {
            const val = fragParams.get(key) ?? '';
            const valRedacted = redactSensitiveText(val);
            if (valRedacted.redactedCount > 0) {
              fragParams.set(key, valRedacted.value);
              redactedFields.push(`fragment_value:${key.toLowerCase()}`);
              fragChanged = true;
            }
          }
        }
        if (fragChanged) {
          parsed.hash = `#${fragParams.toString()}`;
        }
      } else {
        const fragRedacted = redactSensitiveText(rawFragment);
        if (fragRedacted.redactedCount > 0) {
          parsed.hash = `#${fragRedacted.value}`;
          redactedFields.push('fragment:value');
        }
      }
    }
    return {
      value: parsed.toString(),
      redactedCount: redactedFields.length,
      redactedFields,
    };
  } catch {
    return redactSensitiveText(rawUrl);
  }
}

export function redactSensitiveText(
  text: string,
  knownSecrets: readonly string[] = [],
): RedactionResult<string> {
  let out = text;
  const redactedFields: string[] = [];

  // Scrub known secret values first (longest first to avoid partial leaks)
  const sortedSecrets = [...knownSecrets]
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of sortedSecrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join(REDACTED_PLACEHOLDER);
      redactedFields.push('known_secret');
    }
  }

  // Try structured JSON redaction if text is JSON
  const trimmed = out.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const jsonResult = redactUnknownValue(parsed, knownSecrets);
      if (jsonResult.redactedCount > 0) {
        return {
          value: JSON.stringify(jsonResult.value),
          redactedCount: jsonResult.redactedCount + redactedFields.length,
          redactedFields: [...redactedFields, ...jsonResult.redactedFields],
        };
      }
    } catch {
      // Fall through to regex scrubbing
    }
  }

  for (const pattern of SECRET_VALUE_PATTERNS) {
    const before = out;
    out = out.replace(pattern.regex, REDACTED_PLACEHOLDER);
    if (out !== before) {
      redactedFields.push(`pattern:${pattern.label}`);
    }
  }

  // Inline password/secret/token redaction that preserves safe runtime lookups and [REDACTED]
  const beforeInline = out;
  INLINE_SECRET_REGEX.lastIndex = 0;
  out = out.replace(
    INLINE_SECRET_REGEX,
    (full: string, prefix: string, val: string, suffix?: string) => {
      if (isSafeNonSecretValue(val)) {
        return full;
      }
      return `${prefix}${REDACTED_PLACEHOLDER}${suffix ?? ''}`;
    },
  );
  INLINE_SECRET_REGEX.lastIndex = 0;
  if (out !== beforeInline) {
    redactedFields.push('pattern:inline_password');
  }

  return {
    value: out,
    redactedCount: redactedFields.length,
    redactedFields,
  };
}

export function redactUnknownValue(
  input: unknown,
  knownSecrets: readonly string[] = [],
  pathPrefix = '',
): RedactionResult<unknown> {
  if (typeof input === 'string') {
    return redactSensitiveText(input, knownSecrets);
  }
  if (Array.isArray(input)) {
    const out: unknown[] = [];
    const fields: string[] = [];
    let count = 0;
    for (let i = 0; i < input.length; i++) {
      const r = redactUnknownValue(input[i], knownSecrets, `${pathPrefix}[${i}]`);
      out.push(r.value);
      count += r.redactedCount;
      fields.push(...r.redactedFields);
    }
    return { value: out, redactedCount: count, redactedFields: fields };
  }
  if (input !== null && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    const fields: string[] = [];
    let count = 0;
    for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
      const fieldPath = pathPrefix ? `${pathPrefix}.${key}` : key;
      if (isSensitiveKey(key)) {
        out[key] = REDACTED_PLACEHOLDER;
        count += 1;
        fields.push(`field:${fieldPath}`);
      } else {
        const r = redactUnknownValue(val, knownSecrets, fieldPath);
        out[key] = r.value;
        count += r.redactedCount;
        fields.push(...r.redactedFields);
      }
    }
    return { value: out, redactedCount: count, redactedFields: fields };
  }
  return { value: input, redactedCount: 0, redactedFields: [] };
}

/**
 * Checks whether a serialized text payload appears to contain unredacted secrets.
 */
export function detectUnredactedSecrets(
  text: string,
  knownSecrets: readonly string[] = [],
): string[] {
  const findings: string[] = [];
  for (const secret of knownSecrets) {
    if (secret.length >= 4 && text.includes(secret)) {
      findings.push('known_secret_leaked');
    }
  }
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.regex.lastIndex = 0;
    if (pattern.regex.test(text)) {
      findings.push(pattern.label);
    }
    pattern.regex.lastIndex = 0;
  }

  INLINE_SECRET_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_SECRET_REGEX.exec(text)) !== null) {
    const value = match[2] ?? '';
    if (!isSafeNonSecretValue(value)) {
      findings.push('inline_password');
      break;
    }
  }
  INLINE_SECRET_REGEX.lastIndex = 0;

  return Array.from(new Set(findings));
}

export interface ResolvedSecretHandle {
  readonly ref: SecretReference;
  readonly present: boolean;
  readonly maskedPreview: string;
  /** Returns raw secret ONLY for direct outbound runtime transport; never serialize. */
  readonly revealForTransportOnly: () => string | undefined;
}

export type SecretVaultBackendType = 'windows-dpapi' | 'aes-256-gcm';

export interface DpapiBridge {
  protect(plainKey: Buffer): Promise<Buffer>;
  unprotect(protectedKey: Buffer): Promise<Buffer>;
}

export interface SecretVaultAuditEvent {
  readonly action: 'secret_set' | 'secret_rotated' | 'secret_deleted' | 'secret_vault_migrated';
  readonly key: string;
  readonly outcome: 'allowed' | 'denied';
  readonly backend?: SecretVaultBackendType;
  readonly details?: Record<string, unknown>;
}

export interface LocalSecretProviderOptions {
  /** Override platform for deterministic testing (defaults to process.platform). */
  readonly platform?: NodeJS.Platform;
  /** Force a specific encryption backend ('auto' uses windows-dpapi on win32 unless encryptionKey/APE_VAULT_KEY is set). */
  readonly backend?: 'auto' | SecretVaultBackendType;
  /** Explicit passphrase/master key for AES-256-GCM encryption (otherwise reads env.APE_VAULT_KEY). */
  readonly encryptionKey?: string;
  /** Injectable DPAPI bridge for unit testing; defaults to real Windows ProtectedData via stdin. */
  readonly dpapiBridge?: DpapiBridge;
  /** Bypass in-memory unwrapped DPAPI key cache (useful for explicit round-trip verification tests). */
  readonly bypassDpapiCache?: boolean;
  /** Allow read-only access to pre-existing legacy plaintext vaults without mutating them (default true). */
  readonly allowLegacyPlaintextRead?: boolean;
  /** Optional metadata-only audit hook (NEVER receives raw secret values). */
  readonly onAuditEvent?: (event: SecretVaultAuditEvent) => Promise<void> | void;
}

export interface EncryptedSecretVaultEnvelope {
  readonly schemaVersion: '2.0.0';
  readonly encrypted: true;
  readonly backend: SecretVaultBackendType;
  readonly algorithm: 'aes-256-gcm';
  readonly iv: string;
  readonly authTag: string;
  readonly salt?: string;
  readonly ciphertext: string;
  readonly updatedAt: string;
}

export interface SecretVaultSecurityReport {
  readonly vaultPath: string;
  readonly exists: boolean;
  readonly encrypted: boolean;
  readonly backend?: SecretVaultBackendType;
  readonly legacyPlaintextDetected: boolean;
  readonly gitignored: boolean;
  readonly safe: boolean;
  readonly issues: string[];
}

const DPAPI_KEY_CACHE = new Map<string, Buffer>();
const MAX_DPAPI_CACHE_ENTRIES = 64;

function runPowerShellStdin(script: string, stdinText: string): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(new Error('Windows DPAPI helper timed out'));
    }, 15000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(new Error(`Windows DPAPI helper exited with code ${code}: ${stderr.trim()}`));
        return;
      }
      resolvePromise(stdout.trim());
    });
    child.stdin.write(stdinText, 'utf8');
    child.stdin.end();
  });
}

const defaultWindowsDpapiBridge: DpapiBridge = {
  async protect(plainKey: Buffer): Promise<Buffer> {
    const ps =
      'Add-Type -AssemblyName System.Security; ' +
      '$b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
      '$p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Console]::Out.Write([Convert]::ToBase64String($p))';
    const b64 = await runPowerShellStdin(ps, plainKey.toString('base64'));
    return Buffer.from(b64, 'base64');
  },
  async unprotect(protectedKey: Buffer): Promise<Buffer> {
    const ps =
      'Add-Type -AssemblyName System.Security; ' +
      '$b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
      '$u = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Console]::Out.Write([Convert]::ToBase64String($u))';
    const b64 = await runPowerShellStdin(ps, protectedKey.toString('base64'));
    return Buffer.from(b64, 'base64');
  },
};

function isEncryptedEnvelope(value: unknown): value is EncryptedSecretVaultEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    rec['encrypted'] === true &&
    rec['algorithm'] === 'aes-256-gcm' &&
    (rec['backend'] === 'windows-dpapi' || rec['backend'] === 'aes-256-gcm') &&
    typeof rec['iv'] === 'string' &&
    typeof rec['authTag'] === 'string' &&
    typeof rec['ciphertext'] === 'string'
  );
}

/**
 * Checks whether `.gitignore` in the workspace covers `.ape/.secrets.local.json` and `.ape/.secrets*`.
 */
export async function checkSecretsGitignored(workspaceRoot: string): Promise<boolean> {
  const gitignorePath = join(resolve(workspaceRoot), '.gitignore');
  const raw = await safeReadText(gitignorePath);
  if (raw === null) {
    return false;
  }
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  return lines.some(
    (line) =>
      line === '.ape/.secrets.local.json' ||
      line === '.ape/.secrets*' ||
      line === '.ape/.secrets*.json' ||
      line === '.ape/' ||
      line === '.ape',
  );
}

/**
 * Secure local secret resolver & encrypted vault manager.
 * Reads from process.env or an encrypted `.ape/.secrets.local.json` envelope protected via:
 *   1. Windows DPAPI (`CurrentUser`) key wrapping + AES-256-GCM (default on `win32`), OR
 *   2. Authenticated AES-256-GCM with scrypt key derivation (`APE_VAULT_KEY` / explicit `encryptionKey`).
 * Fails closed when neither OS-native protection nor an encryption key is configured.
 * Never persists or logs raw secret values in plaintext.
 */
export class LocalSecretProvider {
  private readonly workspaceRoot: string;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly platform: NodeJS.Platform;
  private readonly requestedBackend: 'auto' | SecretVaultBackendType;
  private readonly explicitEncryptionKey?: string;
  private readonly dpapiBridge: DpapiBridge;
  private readonly bypassDpapiCache: boolean;
  private readonly allowLegacyPlaintextRead: boolean;
  private readonly onAuditEvent?: (event: SecretVaultAuditEvent) => Promise<void> | void;

  public constructor(
    workspaceRoot: string,
    env: Readonly<Record<string, string | undefined>> = process.env,
    options: LocalSecretProviderOptions = {},
  ) {
    this.workspaceRoot = resolve(workspaceRoot);
    this.env = env;
    this.platform = options.platform ?? process.platform;
    this.requestedBackend = options.backend ?? 'auto';
    if (options.encryptionKey !== undefined) {
      this.explicitEncryptionKey = options.encryptionKey;
    }
    this.dpapiBridge = options.dpapiBridge ?? defaultWindowsDpapiBridge;
    this.bypassDpapiCache = options.bypassDpapiCache ?? false;
    this.allowLegacyPlaintextRead = options.allowLegacyPlaintextRead ?? true;
    if (options.onAuditEvent) {
      this.onAuditEvent = options.onAuditEvent;
    }
  }

  private getVaultPath(): string {
    return join(this.workspaceRoot, '.ape', '.secrets.local.json');
  }

  private getDpapiKeyPath(): string {
    return join(this.workspaceRoot, '.ape', '.secrets.key.dpapi');
  }

  private getConfiguredPassphrase(): string | undefined {
    const key = this.explicitEncryptionKey ?? this.env['APE_VAULT_KEY'];
    return typeof key === 'string' && key.trim().length > 0 ? key : undefined;
  }

  private selectWriteBackend(): SecretVaultBackendType {
    const passphrase = this.getConfiguredPassphrase();
    if (this.requestedBackend === 'aes-256-gcm') {
      if (!passphrase) {
        throw new PolicyViolationError({
          rule: 'secret_vault_encryption_unavailable',
          message:
            'Secret vault encryption failed closed: AES-256-GCM backend requires APE_VAULT_KEY or explicit encryptionKey.',
        });
      }
      return 'aes-256-gcm';
    }
    if (this.requestedBackend === 'windows-dpapi') {
      if (this.platform !== 'win32') {
        throw new PolicyViolationError({
          rule: 'secret_vault_encryption_unavailable',
          message: `Windows DPAPI secret backend is unavailable on platform "${this.platform}". Configure APE_VAULT_KEY for AES-256-GCM encryption.`,
        });
      }
      return 'windows-dpapi';
    }
    // Auto mode: prefer explicit passphrase if configured; else Windows DPAPI on win32; else fail closed
    if (passphrase) {
      return 'aes-256-gcm';
    }
    if (this.platform === 'win32') {
      return 'windows-dpapi';
    }
    throw new PolicyViolationError({
      rule: 'secret_vault_encryption_unavailable',
      message:
        'Secret vault encryption failed closed: no OS keychain/DPAPI protection is available on this platform and APE_VAULT_KEY is not set. Refusing to store secrets in plaintext.',
    });
  }

  private async getOrCreateDpapiDataKey(): Promise<Buffer> {
    if (this.platform !== 'win32') {
      throw new PolicyViolationError({
        rule: 'secret_vault_encryption_unavailable',
        message: 'Windows DPAPI key unwrapping is unavailable on non-Windows platforms.',
      });
    }
    const keyPath = this.getDpapiKeyPath();
    const existingB64 = await safeReadText(keyPath);
    if (existingB64 !== null && existingB64.trim().length > 0) {
      const wrapped = Buffer.from(existingB64.trim(), 'base64');
      const cacheKey = createHash('sha256').update(wrapped).digest('hex');
      if (!this.bypassDpapiCache) {
        const cached = DPAPI_KEY_CACHE.get(cacheKey);
        if (cached && cached.length === 32) {
          return cached;
        }
      }
      try {
        const unwrapped = await this.dpapiBridge.unprotect(wrapped);
        if (unwrapped.length !== 32) {
          throw new Error(`Unexpected DPAPI key length (${unwrapped.length})`);
        }
        if (DPAPI_KEY_CACHE.size >= MAX_DPAPI_CACHE_ENTRIES) {
          const oldest = DPAPI_KEY_CACHE.keys().next().value;
          if (oldest) {
            DPAPI_KEY_CACHE.delete(oldest);
          }
        }
        DPAPI_KEY_CACHE.set(cacheKey, unwrapped);
        return unwrapped;
      } catch (err) {
        throw new PolicyViolationError({
          rule: 'secret_vault_decryption_failed',
          message: `Failed to unwrap DPAPI vault key at "${keyPath}": ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    const freshKey = randomBytes(32);
    let wrapped: Buffer;
    try {
      wrapped = await this.dpapiBridge.protect(freshKey);
    } catch (err) {
      throw new PolicyViolationError({
        rule: 'secret_vault_encryption_unavailable',
        message: `Windows DPAPI protection failed closed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    await atomicWriteFile(keyPath, `${wrapped.toString('base64')}\n`);
    const cacheKey = createHash('sha256').update(wrapped).digest('hex');
    if (DPAPI_KEY_CACHE.size >= MAX_DPAPI_CACHE_ENTRIES) {
      const oldest = DPAPI_KEY_CACHE.keys().next().value;
      if (oldest) {
        DPAPI_KEY_CACHE.delete(oldest);
      }
    }
    DPAPI_KEY_CACHE.set(cacheKey, freshKey);
    return freshKey;
  }

  private async encryptVaultPayload(
    vault: Record<string, string>,
    backend: SecretVaultBackendType,
  ): Promise<EncryptedSecretVaultEnvelope> {
    const iv = randomBytes(12);
    const plaintext = Buffer.from(JSON.stringify(vault), 'utf8');
    let key: Buffer;
    let saltB64: string | undefined;

    if (backend === 'windows-dpapi') {
      key = await this.getOrCreateDpapiDataKey();
    } else {
      const passphrase = this.getConfiguredPassphrase();
      if (!passphrase) {
        throw new PolicyViolationError({
          rule: 'secret_vault_encryption_unavailable',
          message:
            'Secret vault encryption failed closed: APE_VAULT_KEY or encryptionKey is required for AES-256-GCM.',
        });
      }
      const salt = randomBytes(16);
      saltB64 = salt.toString('base64');
      key = scryptSync(passphrase, salt, 32);
    }

    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
      schemaVersion: '2.0.0',
      encrypted: true,
      backend,
      algorithm: 'aes-256-gcm',
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
      ...(saltB64 ? { salt: saltB64 } : {}),
      ciphertext: ciphertext.toString('base64'),
      updatedAt: new Date().toISOString(),
    };
  }

  private async decryptVaultEnvelope(
    envelope: EncryptedSecretVaultEnvelope,
    vaultPath: string,
  ): Promise<Record<string, string>> {
    let key: Buffer;
    if (envelope.backend === 'windows-dpapi') {
      key = await this.getOrCreateDpapiDataKey();
    } else {
      const passphrase = this.getConfiguredPassphrase();
      if (!passphrase) {
        throw new PolicyViolationError({
          rule: 'secret_vault_decryption_failed',
          message: `Cannot decrypt AES-256-GCM secret vault "${vaultPath}": APE_VAULT_KEY or encryptionKey is not configured.`,
        });
      }
      if (!envelope.salt) {
        throw new PolicyViolationError({
          rule: 'secret_vault_corrupted',
          message: `Encrypted secret vault "${vaultPath}" is missing required KDF salt.`,
        });
      }
      key = scryptSync(passphrase, Buffer.from(envelope.salt, 'base64'), 32);
    }

    try {
      const iv = Buffer.from(envelope.iv, 'base64');
      const authTag = Buffer.from(envelope.authTag, 'base64');
      const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(authTag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
        'utf8',
      );
      const parsed = JSON.parse(plaintext) as Record<string, unknown>;
      const result: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') {
          result[k] = v;
        }
      }
      return result;
    } catch (err) {
      throw new PolicyViolationError({
        rule: 'secret_vault_decryption_failed',
        message: `Failed to decrypt local secret vault "${vaultPath}": ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private async readVaultStateUnlocked(vaultPath: string): Promise<{
    exists: boolean;
    isLegacyPlaintext: boolean;
    backend?: SecretVaultBackendType;
    entries: Record<string, string>;
  }> {
    const rawVault = await safeReadText(vaultPath);
    if (rawVault === null) {
      return { exists: false, isLegacyPlaintext: false, entries: {} };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawVault);
    } catch {
      throw new PolicyViolationError({
        rule: 'secret_vault_corrupted',
        message: `Local secret vault "${vaultPath}" is not valid JSON`,
      });
    }

    if (isEncryptedEnvelope(parsed)) {
      const entries = await this.decryptVaultEnvelope(parsed, vaultPath);
      return {
        exists: true,
        isLegacyPlaintext: false,
        backend: parsed.backend,
        entries,
      };
    }

    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const entries: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') {
          entries[k] = v;
        }
      }
      return {
        exists: true,
        isLegacyPlaintext: true,
        entries,
      };
    }

    throw new PolicyViolationError({
      rule: 'secret_vault_corrupted',
      message: `Local secret vault "${vaultPath}" has an unsupported format`,
    });
  }

  private async readVaultUnlocked(vaultPath: string): Promise<Record<string, string>> {
    const state = await this.readVaultStateUnlocked(vaultPath);
    if (state.isLegacyPlaintext && !this.allowLegacyPlaintextRead) {
      throw new PolicyViolationError({
        rule: 'secret_vault_legacy_plaintext',
        message: `Legacy plaintext secret vault detected at "${vaultPath}". Run explicit migration with operator approval before reading.`,
      });
    }
    return state.entries;
  }

  private async writeEncryptedVaultUnlocked(
    vaultPath: string,
    vault: Record<string, string>,
  ): Promise<SecretVaultBackendType> {
    const backend = this.selectWriteBackend();
    const envelope = await this.encryptVaultPayload(vault, backend);
    await atomicWriteJson(vaultPath, envelope);
    if (this.platform !== 'win32') {
      await chmod(vaultPath, 0o600).catch(() => undefined);
    }
    return backend;
  }

  public async inspectVaultSecurity(): Promise<SecretVaultSecurityReport> {
    const vaultPath = this.getVaultPath();
    const gitignored = await checkSecretsGitignored(this.workspaceRoot);
    const issues: string[] = [];

    if (!gitignored) {
      issues.push('.gitignore does not ignore .ape/.secrets.local.json / .ape/.secrets*');
    }

    const rawVault = await safeReadText(vaultPath);
    if (rawVault === null) {
      return {
        vaultPath,
        exists: false,
        encrypted: true,
        legacyPlaintextDetected: false,
        gitignored,
        safe: issues.length === 0,
        issues,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawVault);
    } catch {
      issues.push('Local secret vault contains invalid JSON');
      return {
        vaultPath,
        exists: true,
        encrypted: false,
        legacyPlaintextDetected: false,
        gitignored,
        safe: false,
        issues,
      };
    }

    if (isEncryptedEnvelope(parsed)) {
      return {
        vaultPath,
        exists: true,
        encrypted: true,
        backend: parsed.backend,
        legacyPlaintextDetected: false,
        gitignored,
        safe: issues.length === 0,
        issues,
      };
    }

    issues.push(
      'Local secret vault is stored in legacy plaintext JSON; run explicit operator-approved migration to encrypt at rest.',
    );
    return {
      vaultPath,
      exists: true,
      encrypted: false,
      legacyPlaintextDetected: true,
      gitignored,
      safe: false,
      issues,
    };
  }

  /**
   * Explicitly migrates a legacy plaintext `.ape/.secrets.local.json` vault to the
   * encrypted v2 envelope. Requires explicit operator approval (`approvedBy`).
   */
  public async migrateLegacyPlaintextVault(params: {
    approvedBy: string;
  }): Promise<{ migrated: boolean; keyCount: number; backend?: SecretVaultBackendType }> {
    const approver = params.approvedBy.trim();
    if (!approver) {
      throw new ValidationError(
        'Explicit non-empty approvedBy operator identity is required to migrate legacy plaintext vault.',
      );
    }

    const vaultPath = this.getVaultPath();
    return withFileLock(vaultPath, async () => {
      const state = await this.readVaultStateUnlocked(vaultPath);
      if (!state.exists || !state.isLegacyPlaintext) {
        return {
          migrated: false,
          keyCount: Object.keys(state.entries).length,
          ...(state.backend ? { backend: state.backend } : {}),
        };
      }
      const backend = await this.writeEncryptedVaultUnlocked(vaultPath, state.entries);
      await this.onAuditEvent?.({
        action: 'secret_vault_migrated',
        key: '_vault',
        outcome: 'allowed',
        backend,
        details: { approvedBy: approver, keyCount: Object.keys(state.entries).length },
      });
      return {
        migrated: true,
        keyCount: Object.keys(state.entries).length,
        backend,
      };
    });
  }

  public async resolveRef(ref: SecretReference): Promise<ResolvedSecretHandle> {
    let rawValue: string | undefined;

    if (ref.source === 'env') {
      rawValue = this.env[ref.key];
    } else {
      const vaultPath = this.getVaultPath();
      const vault = await this.readVaultUnlocked(vaultPath);
      const candidate = vault[ref.key];
      if (typeof candidate === 'string' && candidate.length > 0) {
        rawValue = candidate;
      }
    }

    const present = typeof rawValue === 'string' && rawValue.length > 0;
    return {
      ref,
      present,
      maskedPreview: present ? `[SECRET:${ref.name}:PRESENT]` : `[SECRET:${ref.name}:MISSING]`,
      revealForTransportOnly: () => rawValue,
    };
  }

  public async collectActiveSecretValues(refs: readonly SecretReference[]): Promise<string[]> {
    const values: string[] = [];
    for (const ref of refs) {
      const handle = await this.resolveRef(ref);
      const val = handle.revealForTransportOnly();
      if (val) {
        values.push(val);
      }
    }
    return values;
  }

  public async setSecret(
    key: string,
    value: string,
  ): Promise<{ key: string; maskedPreview: string; updatedAt: string }> {
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      throw new ValidationError('Secret key must be a non-empty string', { key });
    }
    if (!value) {
      throw new ValidationError('Secret value must be a non-empty string', { key: trimmedKey });
    }

    const vaultPath = this.getVaultPath();
    const updatedAt = new Date().toISOString();
    let backend: SecretVaultBackendType | undefined;
    await withFileLock(vaultPath, async () => {
      const state = await this.readVaultStateUnlocked(vaultPath);
      if (state.isLegacyPlaintext) {
        throw new PolicyViolationError({
          rule: 'secret_vault_legacy_plaintext',
          message:
            'Refused to silently overwrite legacy plaintext secret vault. Run explicit operator-approved migration first.',
        });
      }
      const vault = { ...state.entries, [trimmedKey]: value };
      backend = await this.writeEncryptedVaultUnlocked(vaultPath, vault);
    });

    await this.onAuditEvent?.({
      action: 'secret_set',
      key: trimmedKey,
      outcome: 'allowed',
      ...(backend ? { backend } : {}),
    });

    return {
      key: trimmedKey,
      maskedPreview: `[SECRET:${trimmedKey}:PRESENT]`,
      updatedAt,
    };
  }

  public async rotateSecret(
    key: string,
    newValue: string,
  ): Promise<{ key: string; maskedPreview: string; rotatedAt: string }> {
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      throw new ValidationError('Secret key must be a non-empty string', { key });
    }
    if (!newValue) {
      throw new ValidationError('New secret value must be a non-empty string', {
        key: trimmedKey,
      });
    }

    const vaultPath = this.getVaultPath();
    const rotatedAt = new Date().toISOString();
    let backend: SecretVaultBackendType | undefined;
    await withFileLock(vaultPath, async () => {
      const state = await this.readVaultStateUnlocked(vaultPath);
      if (state.isLegacyPlaintext) {
        throw new PolicyViolationError({
          rule: 'secret_vault_legacy_plaintext',
          message:
            'Refused to silently overwrite legacy plaintext secret vault. Run explicit operator-approved migration first.',
        });
      }
      const vault = { ...state.entries, [trimmedKey]: newValue };
      backend = await this.writeEncryptedVaultUnlocked(vaultPath, vault);
    });

    await this.onAuditEvent?.({
      action: 'secret_rotated',
      key: trimmedKey,
      outcome: 'allowed',
      ...(backend ? { backend } : {}),
    });

    return {
      key: trimmedKey,
      maskedPreview: `[SECRET:${trimmedKey}:PRESENT]`,
      rotatedAt,
    };
  }

  public async deleteSecret(key: string): Promise<boolean> {
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      return false;
    }

    const vaultPath = this.getVaultPath();
    let backend: SecretVaultBackendType | undefined;
    const deleted = await withFileLock(vaultPath, async () => {
      const state = await this.readVaultStateUnlocked(vaultPath);
      if (state.isLegacyPlaintext) {
        throw new PolicyViolationError({
          rule: 'secret_vault_legacy_plaintext',
          message:
            'Refused to silently modify legacy plaintext secret vault. Run explicit operator-approved migration first.',
        });
      }
      if (!(trimmedKey in state.entries)) {
        return false;
      }
      const { [trimmedKey]: _removed, ...rest } = state.entries;
      backend = await this.writeEncryptedVaultUnlocked(vaultPath, rest);
      return true;
    });

    if (deleted) {
      await this.onAuditEvent?.({
        action: 'secret_deleted',
        key: trimmedKey,
        outcome: 'allowed',
        ...(backend ? { backend } : {}),
      });
    }
    return deleted;
  }

  public async listSecretKeys(): Promise<
    Array<{ key: string; source: 'local_vault'; maskedPreview: string }>
  > {
    const vaultPath = this.getVaultPath();
    const vault = await this.readVaultUnlocked(vaultPath);
    return Object.keys(vault)
      .sort()
      .map((key) => ({
        key,
        source: 'local_vault' as const,
        maskedPreview: `[SECRET:${key}:PRESENT]`,
      }));
  }

  public async checkAvailability(
    refs: Record<string, SecretReference>,
    profileName = 'default',
  ): Promise<CredentialAvailabilityResult> {
    const checkedRefs: CredentialAvailabilityResult['checkedRefs'] = [];
    const missingKeys: string[] = [];

    for (const [key, ref] of Object.entries(refs)) {
      const handle = await this.resolveRef(ref);
      checkedRefs.push({
        key,
        refKey: ref.key,
        source: ref.source,
        available: handle.present,
        maskedPreview: handle.maskedPreview,
      });
      if (!handle.present && ref.required) {
        missingKeys.push(key);
      }
    }

    return {
      profileName,
      available: missingKeys.length === 0,
      checkedRefs,
      missingKeys,
    };
  }
}
