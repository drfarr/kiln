import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { client, generate, pages, types } from '../src/index.ts';

const out = join(dirname(fileURLToPath(import.meta.url)), '.tmp', 'pages');
let api: any;
let seen: string[];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ids = (...list: number[]) => list.map((id) => ({ id }));

/** Answers each list three pages long, in the style its spec describes. */
const fetch = async (input: unknown): Promise<Response> => {
  const url = new URL(String(input));
  seen.push(url.pathname + url.search);
  const q = url.searchParams;
  if (url.pathname === '/owners') return json({ 1: ids(1, 2), 2: ids(3) }[q.get('page')!] ?? []);
  if (url.pathname === '/visits') {
    const cursor = q.get('cursor');
    if (cursor === 'boom') return json({ title: 'no' }, 500);
    return json(cursor === null ? { items: ids(1, 2), next_cursor: 'c2' } : cursor === 'c2' ? { items: ids(3), next_cursor: 'c3' } : { items: [], next_cursor: null });
  }
  const after = Number(q.get('after') ?? 0);
  return json(after < 4 ? { data: ids(after + 1, after + 2), next_after: after + 2 } : { data: [], next_after: null });
};

const collect = async (iterable: AsyncIterable<any>) => {
  const all = [];
  for await (const value of iterable) all.push(value);
  return all;
};

before(async () => {
  await generate({ input: 'test/fixtures/pages.yaml', output: out, importExtension: '.ts', plugins: [types(), client(), pages()] });
  api = await import(pathToFileURL(join(out, 'pages.ts')).href);
});

const options = { fetch, baseUrl: 'http://pages.test' };

test('a page-numbered list is walked until the first empty page', async () => {
  seen = [];
  assert.deepEqual(await collect(api.listOwnersItems({}, options)), ids(1, 2, 3));
  assert.deepEqual(seen, ['/owners?page=1', '/owners?page=2', '/owners?page=3']);
  assert.deepEqual((await collect(api.listOwnersPages({}, options))).map((page) => page.length), [2, 1, 0]);
});

test('a cursor list follows the cursor each page hands back', async () => {
  seen = [];
  assert.deepEqual(await collect(api.listVisitsItems(undefined, options)), ids(1, 2, 3));
  assert.deepEqual(seen, ['/visits', '/visits?cursor=c2', '/visits?cursor=c3']);
});

test('a numeric cursor works, other query parameters are kept, and a starting point is honoured', async () => {
  seen = [];
  assert.deepEqual(await collect(api.listPeopleItems({ query: { limit: 2 } }, options)), ids(1, 2, 3, 4));
  assert.deepEqual(seen, ['/people?limit=2', '/people?limit=2&after=2', '/people?limit=2&after=4']);
  seen = [];
  assert.deepEqual(await collect(api.listPeopleItems({ query: { after: 2 } }, options)), ids(3, 4));
  assert.deepEqual(seen, ['/people?after=2', '/people?after=4']);
});

test('an error response stops the walk by throwing ApiError', async () => {
  await assert.rejects(collect(api.listVisitsPages({ query: { cursor: 'boom' } }, options)), /status 500/);
});

test('only operations with a recognisable pagination style get an iterator', () => {
  assert.deepEqual(Object.keys(api).sort(), ['listOwnersItems', 'listOwnersPages', 'listPeopleItems', 'listPeoplePages', 'listVisitsItems', 'listVisitsPages']);
});

test('a spec with nothing to page gets an empty module with no unused imports', async () => {
  const empty = join(dirname(out), 'pages-empty');
  await generate({ input: 'test/fixtures/root.yaml', output: empty, importExtension: '.ts', plugins: [types(), client(), pages()] });
  const text = await readFile(join(empty, 'pages.ts'), 'utf8');
  assert.doesNotMatch(text, /import/);
  assert.match(text, /export \{\};/);
});
