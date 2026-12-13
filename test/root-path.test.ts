import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { client, drift, generate, mocks, types } from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '.tmp', 'root');
let api: any;
let mock: any;

/** A fetch that records the URL it was asked for and answers with JSON. */
function recorder(body: unknown): { urls: string[]; fetch: (input: unknown) => Promise<Response> } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    },
  };
}

before(async () => {
  await generate({ input: 'test/fixtures/root.yaml', output: out, importExtension: '.ts', plugins: [types(), client(), drift(), mocks()] });
  api = await import(pathToFileURL(join(out, 'index.ts')).href);
  mock = await import(pathToFileURL(join(out, 'mocks.ts')).href);
});

test('an operation at / asks for the base URL itself, with no trailing slash', async () => {
  const { urls, fetch } = recorder({ name: 'api' });
  await api.getRoot({ fetch, baseUrl: 'https://api.example.com/v1' });
  await api.getRoot({ fetch, baseUrl: 'https://api.example.com/v1/' });
  await api.getRoot({ fetch, baseUrl: 'https://api.example.com' });
  await api.listItems({ fetch, baseUrl: 'https://api.example.com/v1' });
  assert.deepEqual(urls, [
    'https://api.example.com/v1',
    'https://api.example.com/v1',
    'https://api.example.com',
    'https://api.example.com/v1/items',
  ]);
});

test('an operation at / with no base URL still asks for /', async () => {
  const { urls, fetch } = recorder({ name: 'api' });
  await api.getRoot({ fetch, baseUrl: '' });
  assert.deepEqual(urls, ['/']);
});

test('the mock fetch answers an operation at / under a base path', async () => {
  const options = { fetch: mock.mockFetch(), baseUrl: 'http://mock.test/api' };
  assert.equal((await api.getRoot(options)).data.name, 'name');
  assert.deepEqual((await api.listItems(options)).data, ['string']);
  assert.equal((await api.getRoot({ fetch: mock.mockFetch(), baseUrl: 'http://mock.test' })).data.name, 'name');
});

test('with a base URL, the mock fetch answers 404 for a path the spec does not have', async () => {
  for (const baseUrl of ['http://mock.test/api', 'http://mock.test/api/', 'http://mock.test']) {
    const fetch = mock.mockFetch({}, { baseUrl });
    const options = { fetch, baseUrl };
    assert.equal((await api.getRoot(options)).data.name, 'name');
    assert.deepEqual((await api.listItems(options)).data, ['string']);
    const base = baseUrl.replace(/\/$/, '');
    assert.equal((await fetch(`${base}/unknown`)).status, 404);
    assert.equal((await fetch(`${base}/other/items`)).status, 404);
  }
  assert.equal((await mock.mockFetch({}, { baseUrl: 'http://mock.test/api' })('http://mock.test/v2')).status, 404);
});
