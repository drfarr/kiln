import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { client, drift, generate, mocks, types } from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const load = (out: string, module: string): Promise<any> => import(pathToFileURL(join(out, module)).href);

test('mock values come from the spec example, then the format, then the property name', async () => {
  const out = join(here, '.tmp', 'realistic');
  await generate({ input: 'test/fixtures/realistic.yaml', output: out, importExtension: '.ts', plugins: [types(), client(), drift(), mocks()] });
  const [{ manifest }, { check }, mock] = await Promise.all([load(out, 'drift.ts'), load(out, 'drift-runtime.ts'), load(out, 'mocks.ts')]);
  const data = mock.mockData('getUser');
  assert.deepEqual(data, {
    id: '1',
    email: 'user@example.com',
    nickname: 'Dan',
    age: 34,
    // 1.5 is not an integer, so the example is ignored.
    score: 1,
    active: false,
    created_at: '2024-01-01T00:00:00Z',
    avatarUrl: 'https://example.com/image.png',
    first_name: 'Jane',
    phones: ['+1 555 0100'],
    ip: '192.0.2.1',
    plan: 'free',
    notes: 'notes',
  });
  assert.deepEqual(check(data, manifest.operations.getUser[200], manifest.schemas), []);
});

test('without the mocks plugin, the drift manifest carries no examples', async () => {
  const out = join(here, '.tmp', 'realistic-drift-only');
  await generate({ input: 'test/fixtures/realistic.yaml', output: out, importExtension: '.ts', plugins: [types(), client(), drift()] });
  const { manifest } = await load(out, 'drift.ts');
  assert.deepEqual(manifest.schemas.User.props.nickname, { t: 'string' });
  assert.deepEqual(manifest.schemas.User.props.ip, { t: 'string' });
});
