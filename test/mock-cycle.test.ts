import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { client, drift, generate, mocks, types } from '../src/index.ts';

const out = join(dirname(fileURLToPath(import.meta.url)), '.tmp', 'cycle');

test('a required property that leads back to its own schema is cut at the nearest optional value, not set to null', async () => {
  await generate({ input: 'test/fixtures/cycle.yaml', output: out, importExtension: '.ts', plugins: [types(), client(), drift(), mocks()] });
  const load = (module: string): Promise<any> => import(pathToFileURL(join(out, module)).href);
  const [{ manifest }, { check }, mock] = await Promise.all([load('drift.ts'), load('drift-runtime.ts'), load('mocks.ts')]);
  const data = mock.mockData('getDecision');
  assert.deepEqual(data, { type: 'type', union: [] });
  assert.deepEqual(check(data, manifest.operations.getDecision[200], manifest.schemas), []);
});
