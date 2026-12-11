/**
 * Manual check, not part of `npm test`: for every real spec in test/.tmp/real/specs, generates all
 * outputs and cross-checks three independent generators against each other:
 *   1. every operation's mock response passes the drift checker;
 *   2. every schema's mock value is accepted by its Zod schema.
 * Run: node test/real-check.ts
 */
import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { client, drift, generate, mocks, query, types, zod } from '../src/index.ts';

const root = join(import.meta.dirname, '..');
const specs = join(root, 'test/.tmp/real/specs');
let failed = false;

for (const file of readdirSync(specs).filter((name) => name.endsWith('.json')).sort()) {
  const name = basename(file, '.json');
  const out = join(root, 'test/.tmp/real/out', `${name}-check`);
  await generate(
    { input: join(specs, file), output: out, importExtension: '.ts', plugins: [types(), client(), drift(), query(), zod(), mocks()] },
    { cwd: root },
  );
  // The generated code is plain TypeScript that Node imports directly.
  const load = (module: string): Promise<any> => import(pathToFileURL(join(out, module)).href);
  const [{ manifest }, { check }, mock, { example }, schemas] = await Promise.all([
    load('drift.ts'), load('drift-runtime.ts'), load('mocks.ts'), load('mock-runtime.ts'), load('zod.ts'),
  ]);

  let operations = 0;
  const drifted: string[] = [];
  const started = Date.now();
  for (const route of mock.routes) {
    const node = manifest.operations[route.id][route.status];
    if (!node) continue;
    operations++;
    const issues = check(mock.mockData(route.id), node, manifest.schemas);
    if (issues.length) drifted.push(`${route.id}: ${issues[0].path} ${issues[0].message}`);
  }
  const mockMs = Date.now() - started;

  let validated = 0;
  const rejected: string[] = [];
  for (const schemaName of Object.keys(manifest.schemas)) {
    const value = example({ t: 'ref', name: schemaName }, manifest.schemas);
    const result = schemas[schemaName].safeParse(value);
    validated++;
    if (!result.success) rejected.push(`${schemaName}: ${result.error.issues[0].path.join('.')} ${result.error.issues[0].message}`);
  }

  console.log(`${name}: ${operations} mock responses, ${drifted.length} fail the drift check (${mockMs} ms); ${validated} schemas, ${rejected.length} mock values rejected by Zod`);
  for (const line of [...drifted.slice(0, 5), ...rejected.slice(0, 8)]) console.log(`  ${line}`);
  if (drifted.length || rejected.length) failed = true;
}
process.exitCode = failed ? 1 : 0;
