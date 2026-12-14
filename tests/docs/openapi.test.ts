import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import SwaggerParser from '@apidevtools/swagger-parser';
import { describe, expect, it } from 'vitest';
import { apiRoutes } from '../../src/docs/apiRoutes';
import { buildOpenApiDocument, operationId } from '../../src/docs/openapi';
import { buildPostmanCollection } from '../../src/docs/postman';
import { api, P } from '../helpers/api';

const SRC = join(__dirname, '..', '..', 'src');
const key = (method: string, path: string) => `${method.toUpperCase()} ${path}`;

/** Every route declared in the routers, read from the source: "GET /users/{id}". */
function declaredRoutes(): string[] {
  const mounts = new Map<string, string>(); // router variable → mount path
  for (const m of readFileSync(join(SRC, 'routes.ts'), 'utf8').matchAll(/apiRouter\.use\('([^']+)',\s*(\w+)\)/g)) mounts.set(m[2]!, m[1]!);
  mounts.set('apiRouter', '');
  mounts.set('healthRouter', '/health');

  const files = [join(SRC, 'routes.ts')];
  for (const dir of readdirSync(join(SRC, 'modules'))) {
    for (const f of readdirSync(join(SRC, 'modules', dir))) if (f.endsWith('.routes.ts')) files.push(join(SRC, 'modules', dir, f));
  }
  // Sub-routers mounted without a path inside a mounted router (`distributorAppRouter.use(distributorNetworkRouter)`).
  for (let pass = 0; pass < 3; pass++)
    for (const file of files)
      for (const m of readFileSync(file, 'utf8').matchAll(/(\w+)\.use\(\s*(\w+Router)\s*\)/g))
        if (mounts.has(m[1]!) && !mounts.has(m[2]!)) mounts.set(m[2]!, mounts.get(m[1]!)!);
  const out: string[] = [];
  for (const file of files) {
    for (const m of readFileSync(file, 'utf8').matchAll(/(\w+)\.(get|post|put|patch|delete)\(\s*'([^']*)'/g)) {
      const base = mounts.get(m[1]!);
      if (base === undefined) throw new Error(`Router ${m[1]} in ${file} is not mounted in routes.ts`);
      const full = `${base}${m[3] === '/' && base ? '' : m[3]}`.replace(/:(\w+)/g, '{$1}') || '/';
      out.push(key(m[2]!, base === '/health' ? full.replace(/\/$/, '') || '/health' : full));
    }
  }
  return out.sort();
}

describe('API documentation', () => {
  it('documents exactly the routes the routers declare', () => {
    const documented = apiRoutes.map((r) => key(r.method, r.path)).sort();
    expect(documented).toEqual(declaredRoutes());
  });

  it('is a valid OpenAPI 3.1 document with unique operation ids', async () => {
    const doc = buildOpenApiDocument();
    await expect(SwaggerParser.validate(structuredClone(doc) as never)).resolves.toBeTruthy();
    const ids = apiRoutes.map(operationId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('the files in docs/api are up to date (run `npm run docs:api` after changing routes)', () => {
    const dir = join(__dirname, '..', '..', '..', 'docs', 'api');
    expect(JSON.parse(readFileSync(join(dir, 'openapi.json'), 'utf8'))).toEqual(JSON.parse(JSON.stringify(buildOpenApiDocument())));
    expect(JSON.parse(readFileSync(join(dir, 'rbac-api.postman_collection.json'), 'utf8'))).toEqual(
      JSON.parse(JSON.stringify(buildPostmanCollection())),
    );
  });

  it('serves the document at /openapi.json', async () => {
    const res = await api().get(`${P}/openapi.json`);
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.1.0');
  });

  it('every documented protected route exists and refuses anonymous calls with 401', async () => {
    for (const r of apiRoutes.filter((x) => x.auth !== 'public')) {
      const url = P + r.path.replace(/\{\w+\}/g, '00000000-0000-4000-8000-000000000000');
      const res = await api()[r.method](url);
      // Logout is idempotent: without a cookie there is nothing to end, so it still answers 200.
      expect(res.status, key(r.method, r.path)).toBe(r.path === '/auth/logout' ? 200 : 401);
    }
  });
});
