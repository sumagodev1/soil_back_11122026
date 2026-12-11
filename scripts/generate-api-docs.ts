/**
 * Writes docs/api/openapi.json and docs/api/rbac-api.postman_collection.json from the route table
 * (src/docs/apiRoutes.ts) and the Zod validators. Run after changing a route:  npm run docs:api
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildOpenApiDocument } from '../src/docs/openapi';
import { buildPostmanCollection } from '../src/docs/postman';

const outDir = join(__dirname, '..', '..', 'docs', 'api');
mkdirSync(outDir, { recursive: true });
const write = (name: string, value: unknown) => {
  writeFileSync(join(outDir, name), `${JSON.stringify(value, null, 2)}\n`);
  console.log(`wrote docs/api/${name}`);
};
write('openapi.json', buildOpenApiDocument());
write('rbac-api.postman_collection.json', buildPostmanCollection());
