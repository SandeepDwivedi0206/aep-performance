import { createHash } from 'node:crypto';
import {
  ApiEndpointSchema,
  EvidenceReferenceSchema,
  HttpMethodSchema,
  type ApiEndpoint,
  type ApiParameter,
  type AuthStrategy,
  type EvidenceReference,
  type HttpMethod,
} from '@ape/shared';

export interface OpenApiDiscoveryResult {
  readonly specVersion: string;
  readonly title: string;
  readonly baseUrl?: string;
  readonly endpoints: ApiEndpoint[];
  readonly detectedAuthStrategies: AuthStrategy[];
  readonly securitySchemeHeaders: {
    name: string;
    kind: 'header' | 'cookie' | 'query_param';
    prefix?: string;
  }[];
  readonly evidence: EvidenceReference[];
}

const HTTP_METHODS = new Set(['get', 'head', 'options', 'post', 'put', 'patch', 'delete']);
const STATE_CHANGING_METHODS = new Set<HttpMethod>(['POST', 'PUT', 'PATCH', 'DELETE']);

export function normalizeEndpointPath(rawPath: string): string {
  const withoutQuery = rawPath.split('?')[0] ?? rawPath;
  const trimmed = withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`;
  return trimmed
    .split('/')
    .map((segment) => {
      if (!segment) {
        return '';
      }
      if (segment.startsWith('{') && segment.endsWith('}')) {
        return segment;
      }
      if (segment.startsWith(':') && segment.length > 1) {
        return `{${segment.slice(1)}}`;
      }
      if (
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(segment)
      ) {
        return '{uuid}';
      }
      if (/^\d+$/.test(segment)) {
        return '{id}';
      }
      if (/^[0-9a-f]{24}$/i.test(segment)) {
        return '{objectId}';
      }
      return segment;
    })
    .join('/')
    .replace(/\/+/g, '/');
}

export function makeEndpointId(method: HttpMethod, normalizedPath: string): string {
  const hash = createHash('sha256')
    .update(`${method}:${normalizedPath}`)
    .digest('hex')
    .slice(0, 10);
  const slug = normalizedPath
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 32);
  return `ep-${method.toLowerCase()}-${slug || 'root'}-${hash}`;
}

/**
 * Discovers API endpoints, parameters, response codes, and security schemes
 * from an OpenAPI 3.x or Swagger 2.0 specification object.
 */
export function discoverFromOpenApiDocument(
  spec: Record<string, unknown>,
  sourceRef = 'openapi-spec',
): OpenApiDiscoveryResult {
  const now = new Date().toISOString();
  const openapiVersion =
    typeof spec['openapi'] === 'string'
      ? spec['openapi']
      : typeof spec['swagger'] === 'string'
        ? spec['swagger']
        : 'unknown';

  const info = (spec['info'] ?? {}) as Record<string, unknown>;
  const title = typeof info['title'] === 'string' ? info['title'] : 'Unnamed OpenAPI Spec';

  let baseUrl: string | undefined;
  const servers = spec['servers'];
  if (Array.isArray(servers) && servers.length > 0) {
    const first = servers[0] as Record<string, unknown> | undefined;
    if (first && typeof first['url'] === 'string' && /^https?:\/\//i.test(first['url'])) {
      baseUrl = first['url'];
    }
  } else if (typeof spec['host'] === 'string') {
    const schemes = Array.isArray(spec['schemes']) ? spec['schemes'] : ['https'];
    const scheme = typeof schemes[0] === 'string' ? schemes[0] : 'https';
    const basePath = typeof spec['basePath'] === 'string' ? spec['basePath'] : '';
    baseUrl = `${scheme}://${spec['host']}${basePath}`;
  }

  const detectedAuthStrategies = new Set<AuthStrategy>();
  const securitySchemeHeaders: {
    name: string;
    kind: 'header' | 'cookie' | 'query_param';
    prefix?: string;
  }[] = [];

  const components = (spec['components'] ?? {}) as Record<string, unknown>;
  const securitySchemes = (components['securitySchemes'] ??
    spec['securityDefinitions'] ??
    {}) as Record<string, Record<string, unknown>>;

  for (const [, schemeDef] of Object.entries(securitySchemes)) {
    const type = typeof schemeDef['type'] === 'string' ? schemeDef['type'].toLowerCase() : '';
    const scheme = typeof schemeDef['scheme'] === 'string' ? schemeDef['scheme'].toLowerCase() : '';
    const paramIn = typeof schemeDef['in'] === 'string' ? schemeDef['in'].toLowerCase() : '';
    const paramName = typeof schemeDef['name'] === 'string' ? schemeDef['name'] : '';

    if (type === 'http' && scheme === 'bearer') {
      detectedAuthStrategies.add('bearer_jwt');
      securitySchemeHeaders.push({ name: 'Authorization', kind: 'header', prefix: 'Bearer' });
    } else if (type === 'http' && scheme === 'basic') {
      detectedAuthStrategies.add('basic');
      securitySchemeHeaders.push({ name: 'Authorization', kind: 'header', prefix: 'Basic' });
    } else if (type === 'oauth2' || type === 'openidconnect') {
      detectedAuthStrategies.add('oauth2');
      securitySchemeHeaders.push({ name: 'Authorization', kind: 'header', prefix: 'Bearer' });
    } else if (type === 'apikey') {
      if (paramIn === 'cookie') {
        detectedAuthStrategies.add('cookie_session');
        if (paramName) {
          securitySchemeHeaders.push({ name: paramName, kind: 'cookie' });
        }
      } else if (paramIn === 'query') {
        detectedAuthStrategies.add('api_key');
        if (paramName) {
          securitySchemeHeaders.push({ name: paramName, kind: 'query_param' });
        }
      } else {
        detectedAuthStrategies.add('api_key');
        if (paramName) {
          securitySchemeHeaders.push({ name: paramName, kind: 'header' });
        }
      }
    }
  }

  const globalSecurity = Array.isArray(spec['security']) ? spec['security'] : [];
  const pathsObj = (spec['paths'] ?? {}) as Record<string, Record<string, unknown>>;
  const endpoints: ApiEndpoint[] = [];
  const evidence: EvidenceReference[] = [];

  const specEvidenceId = `ev-openapi-${createHash('sha256').update(sourceRef).digest('hex').slice(0, 8)}`;
  evidence.push(
    EvidenceReferenceSchema.parse({
      id: specEvidenceId,
      type: 'artifact_file',
      source: sourceRef,
      summary: `OpenAPI/Swagger ${openapiVersion} specification "${title}" (${Object.keys(pathsObj).length} paths)`,
      capturedAt: now,
    }),
  );

  for (const [rawPath, pathItem] of Object.entries(pathsObj)) {
    if (!pathItem || typeof pathItem !== 'object') {
      continue;
    }
    const pathLevelParams = Array.isArray(pathItem['parameters'])
      ? (pathItem['parameters'] as Record<string, unknown>[])
      : [];

    for (const [rawMethod, opRaw] of Object.entries(pathItem)) {
      if (!HTTP_METHODS.has(rawMethod.toLowerCase()) || !opRaw || typeof opRaw !== 'object') {
        continue;
      }
      const method = HttpMethodSchema.parse(rawMethod.toUpperCase());
      const op = opRaw as Record<string, unknown>;
      const normalizedPath = normalizeEndpointPath(rawPath);

      const opParams = Array.isArray(op['parameters'])
        ? (op['parameters'] as Record<string, unknown>[])
        : [];
      const parameters: ApiParameter[] = [];
      for (const p of [...pathLevelParams, ...opParams]) {
        const name = typeof p['name'] === 'string' ? p['name'] : '';
        const pIn = typeof p['in'] === 'string' ? p['in'] : '';
        if (
          !name ||
          (pIn !== 'path' &&
            pIn !== 'query' &&
            pIn !== 'header' &&
            pIn !== 'cookie' &&
            pIn !== 'body')
        ) {
          continue;
        }
        const schema = (p['schema'] ?? {}) as Record<string, unknown>;
        const schemaType =
          typeof schema['type'] === 'string'
            ? schema['type']
            : typeof p['type'] === 'string'
              ? p['type']
              : 'string';
        parameters.push({
          name,
          in: pIn,
          required: Boolean(p['required']),
          schemaType,
        });
      }

      const requestContentTypes: string[] = [];
      const reqBody = op['requestBody'] as Record<string, unknown> | undefined;
      if (
        reqBody &&
        typeof reqBody === 'object' &&
        reqBody['content'] &&
        typeof reqBody['content'] === 'object'
      ) {
        requestContentTypes.push(...Object.keys(reqBody['content'] as Record<string, unknown>));
      } else if (Array.isArray(op['consumes'])) {
        requestContentTypes.push(
          ...op['consumes'].filter((v): v is string => typeof v === 'string'),
        );
      }

      const responseStatuses: number[] = [];
      const responseContentTypes = new Set<string>();
      const responses = (op['responses'] ?? {}) as Record<string, Record<string, unknown>>;
      for (const [statusKey, respDef] of Object.entries(responses)) {
        const code = Number.parseInt(statusKey, 10);
        if (Number.isInteger(code) && code >= 100 && code <= 599) {
          responseStatuses.push(code);
        }
        if (respDef && typeof respDef['content'] === 'object' && respDef['content'] !== null) {
          for (const ct of Object.keys(respDef['content'] as Record<string, unknown>)) {
            responseContentTypes.add(ct);
          }
        }
      }

      const opSecurity = Array.isArray(op['security']) ? op['security'] : globalSecurity;
      const authSchemes: string[] = [];
      for (const secObj of opSecurity) {
        if (secObj && typeof secObj === 'object') {
          authSchemes.push(...Object.keys(secObj as Record<string, unknown>));
        }
      }

      const tags = Array.isArray(op['tags'])
        ? op['tags'].filter((t): t is string => typeof t === 'string')
        : [];

      endpoints.push(
        ApiEndpointSchema.parse({
          id: makeEndpointId(method, normalizedPath),
          method,
          path: rawPath,
          normalizedPath,
          summary: typeof op['summary'] === 'string' ? op['summary'] : '',
          tags,
          parameters,
          requestContentTypes,
          responseStatuses,
          responseContentTypes: Array.from(responseContentTypes),
          requiresAuth: authSchemes.length > 0,
          authSchemes,
          isStateChanging: STATE_CHANGING_METHODS.has(method),
          sources: ['openapi'],
          evidenceIds: [specEvidenceId],
          confidence: 0.95,
        }),
      );
    }
  }

  return {
    specVersion: openapiVersion,
    title,
    ...(baseUrl ? { baseUrl } : {}),
    endpoints,
    detectedAuthStrategies: Array.from(detectedAuthStrategies),
    securitySchemeHeaders,
    evidence,
  };
}
