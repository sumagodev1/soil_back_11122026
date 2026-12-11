import { z } from 'zod';
import { env } from '../config/env';
import { apiRoutes, type RouteDoc } from './apiRoutes';
import { isServerRoot } from './openapi';

type Json = Record<string, unknown>;

/** A plausible value for one JSON-schema property (used when a route has no hand-written example). */
function sample(name: string, s: Json): unknown {
  if ('default' in s) return s.default;
  if (Array.isArray(s.enum)) return s.enum[0];
  const type = Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : s.type;
  if (s.format === 'uuid') return `{{${name}}}`;
  if (s.format === 'email') return 'user@example.com';
  if (type === 'boolean') return true;
  if (type === 'integer' || type === 'number') return 0;
  if (type === 'array') return [];
  if (type === 'object') return {};
  if (/password/i.test(name)) return 'Str0ng#Pass';
  return `<${name}>`;
}

function exampleBody(r: RouteDoc): Json | undefined {
  if (r.example) return r.example;
  if (!r.body) return undefined;
  const s = z.toJSONSchema(r.body, { io: 'input', unrepresentable: 'any' }) as { properties?: Record<string, Json>; required?: string[] };
  const props = Object.entries(s.properties ?? {});
  // Required fields; for "at least one field" updates, the first property.
  const chosen = s.required?.length ? props.filter(([k]) => s.required!.includes(k)) : props.slice(0, 1);
  return Object.fromEntries(chosen.map(([k, v]) => [k, sample(k, v)]));
}

const LOGIN_SCRIPT = [
  '// Saves the access token for every other request in this collection.',
  'const body = pm.response.json();',
  'if (body.success && body.data && body.data.accessToken) {',
  "  pm.collectionVariables.set('accessToken', body.data.accessToken);",
  '}',
];

function request(r: RouteDoc): Json {
  const root = isServerRoot(r.path) ? '{{origin}}' : '{{baseUrl}}';
  const path = r.path.replace(/\{(\w+)\}/g, ':$1');
  const segments = path.split('/').filter(Boolean);
  const pathVars = (r.path.match(/\{(\w+)\}/g) ?? []).map((p) => ({ key: p.slice(1, -1), value: '' }));
  const body = exampleBody(r);
  const scripts = r.path === '/auth/login' || r.path === '/auth/refresh' || r.path === '/auth/change-password';
  return {
    name: r.summary,
    ...(scripts ? { event: [{ listen: 'test', script: { type: 'text/javascript', exec: LOGIN_SCRIPT } }] } : {}),
    request: {
      method: r.method.toUpperCase(),
      ...(r.auth === 'bearer' ? {} : { auth: { type: 'noauth' } }),
      header: body ? [{ key: 'Content-Type', value: 'application/json' }] : [],
      url: {
        raw: `${root}${path === '/' ? '' : path}`,
        host: [root],
        path: segments,
        ...(pathVars.length ? { variable: pathVars } : {}),
      },
      ...(body ? { body: { mode: 'raw', raw: JSON.stringify(body, null, 2), options: { raw: { language: 'json' } } } } : {}),
      description: [r.description, r.permissions?.length ? `Requires: ${r.permissions.join(' and ')}` : undefined]
        .filter(Boolean)
        .join('\n\n'),
    },
  };
}

/** Postman collection (v2.1) for the whole API, grouped by tag. Run "Sign in" first. */
export function buildPostmanCollection(): Json {
  const tags = [...new Set(apiRoutes.map((r) => r.tag))];
  return {
    info: {
      name: 'RBAC Management API',
      description:
        'Generated from the API route table (npm run docs:api). Set `origin`, run Auth → "Sign in with email or username", ' +
        'and the access token is stored in `accessToken` for every other request. The refresh cookie is kept by Postman automatically.',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{accessToken}}', type: 'string' }] },
    variable: [
      { key: 'origin', value: 'http://localhost:5000' },
      { key: 'baseUrl', value: `{{origin}}${env.API_PREFIX}` },
      { key: 'accessToken', value: '' },
    ],
    item: tags.map((tag) => ({ name: tag, item: apiRoutes.filter((r) => r.tag === tag).map(request) })),
  };
}
