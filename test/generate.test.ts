import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { client, drift as driftPlugin, generate, mocks, query, types, zod, type Config, type GenerateResult } from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const out = join(here, '.tmp', 'petshop');
const config: Config = {
  input: 'test/fixtures/petshop.yaml',
  output: out,
  importExtension: '.ts',
  plugins: [types(), client(), driftPlugin(), query(), zod(), mocks()],
};

/** Compiled against the real Zod types. Each schema is annotated with its generated type, so this file compiling is the proof they agree. */
const USAGE_ZOD = `import type { Schemas } from './index.ts';
import { mockData, mockFetch } from './mocks.ts';
import { AccountWritable, Pet, Status, TreeNode } from './zod.ts';

export function demo(input: unknown): void {
  const pet: Schemas.Pet = Pet.parse(input);
  const status: 'available' | 'sold' = Status.parse(input);
  const tree: Schemas.TreeNode = TreeNode.parse(input);
  const account: Schemas.AccountWritable = AccountWritable.parse(input);
  void [pet, status, tree, account];

  mockFetch({ getPet: ({ params }) => ({ status: 404, body: { title: params.petId } }) });
  mockData('listPets');
  // @ts-expect-error not an operation
  mockData('nope');
}
`;

/** Compiled against the real TanStack Query types: proves the plain option objects fit its API. */
const USAGE_QUERY = `import { MutationObserver, QueryClient } from '@tanstack/query-core';
import type { Schemas } from './index.ts';
import { createPetMutation, getPetQuery, getPetQueryKey, getTreeQuery, listOwnersInfiniteQuery, listVisitsInfiniteQuery } from './queries.ts';

export async function demo(): Promise<void> {
  const client = new QueryClient();
  const pet: Schemas.Pet = await client.fetchQuery(getPetQuery({ path: { petId: 1 } }));
  const tree: Schemas.TreeNode = await client.fetchQuery(getTreeQuery());
  const cached: Schemas.Pet | undefined = client.getQueryData<Schemas.Pet>(getPetQueryKey({ path: { petId: 1 } }));
  const owners = await client.fetchInfiniteQuery(listOwnersInfiniteQuery());
  const firstPage: Schemas.Owner[] | undefined = owners.pages[0];
  const pageNumber: number | undefined = owners.pageParams[0];
  const visits = await client.fetchInfiniteQuery(listVisitsInfiniteQuery({ query: { limit: 2 } }));
  const cursor: string | undefined = visits.pageParams[0];
  const created: Schemas.Pet = await new MutationObserver(client, createPetMutation()).mutate({ body: { name: 'Rex', kind: 'dog' } });
  void [pet, tree, cached, firstPage, pageNumber, cursor, created];

  // @ts-expect-error petId is required
  getPetQuery({ path: {} });
  // @ts-expect-error the mutation takes the same typed arguments as the client function
  await new MutationObserver(client, createPetMutation()).mutate({ body: { name: 1 } });
}
`;

/** Compiled by tsc as part of the generated output: proves the types are usable, not just valid. */
const USAGE = `import { createPet, createTeam, deletePetsByPetId, getPet, listPets, streamEvents, unwrap, type Schemas } from './index.ts';

export async function demo(): Promise<void> {
  const result = await getPet({ path: { petId: 1 } });
  if (result.ok) {
    const pet: Schemas.Pet = result.data;
    if (pet.kind === 'cat') {
      const indoor: boolean | undefined = pet.indoor;
      void indoor;
    } else {
      const breed: string | undefined = pet.breed;
      void breed;
    }
  } else {
    const status: 404 = result.status;
    const title: string = result.error.title;
    void [status, title];
  }

  const pets: Schemas.Pet[] = await unwrap(listPets());
  const created = await createPet({ body: { name: 'Rex', kind: 'dog' } });
  if (created.ok) {
    const status: 201 = created.status;
    void status;
  }
  const gone = await deletePetsByPetId({ path: { petId: 1 } });
  if (gone.ok) {
    const nothing: undefined = gone.data;
    void nothing;
  }
  for await (const event of await unwrap(streamEvents())) {
    const type: 'created' | 'deleted' = event.type;
    void type;
  }
  void pets;

  // @ts-expect-error petId is required
  await getPet({ path: {} });
  // @ts-expect-error the body is required
  await createPet({});
  // @ts-expect-error "lost" is not a documented status
  await listPets({ query: { status: 'lost' } });
  // @ts-expect-error a cat has no breed
  await createPet({ body: { name: 'Tom', kind: 'cat', breed: 'x' } });

  // Read-only properties are left out of requests, write-only ones out of responses, through references too.
  const team = await unwrap(createTeam({ body: { name: 'A', members: [{ email: 'a@b.test', password: 'secret' }] } }));
  const id: string = team.members[0]!.id;
  void id;
  // @ts-expect-error the password is never returned
  void team.members[0]!.password;
  // @ts-expect-error id is read-only, so it cannot be sent
  await createTeam({ body: { name: 'A', members: [{ id: '1', email: 'a@b.test', password: 'secret' }] } });
  const sent: Schemas.AccountWritable = { email: 'a@b.test', password: 'secret' };
  void sent;
}
`;

const TSCONFIG = {
  compilerOptions: {
    target: 'ES2022',
    lib: ['ES2022', 'DOM', 'DOM.Iterable'],
    module: 'ESNext',
    moduleResolution: 'Bundler',
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    types: [],
  },
  include: ['*.ts'],
};

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

const cat = { id: 1, name: 'Tom', kind: 'cat', status: 'available', tag: null, indoor: true };
const seen: Seen[] = [];
let server: Server;
let first: GenerateResult;
// The generated client is plain TypeScript that Node can import directly.
let api: any;
let drift: any;

before(async () => {
  rmSync(out, { recursive: true, force: true });
  first = await generate(config, { cwd: root });

  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('latin1');
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    switch (`${req.method} ${req.url!.split('?')[0]}`) {
      case 'GET /pets':
        return json(200, [cat]);
      case 'POST /pets':
        return json(201, { ...cat, ...JSON.parse(body), id: 2 });
      case 'GET /pets/1':
        return json(200, cat);
      case 'GET /pets/404':
        return json(404, { title: 'No such pet', status: 404 });
      case 'GET /pets/99':
        // Drifted from the spec: wrong id type, no name, unknown status, extra field.
        return json(200, { id: 'ninety-nine', kind: 'cat', status: 'lost', secret: true });
      case 'GET /pets/500':
        return json(500, { oops: true });
      case 'DELETE /pets/1':
        res.writeHead(204);
        return res.end();
      case 'POST /pets/1/photo':
        return json(200, { url: 'https://img.test/1.png' });
      case 'GET /pets/1/photo':
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(Buffer.from([1, 2, 3]));
      case 'GET /events':
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"type":"created","petId":1}\n\n');
        res.write('data: {"type":"deleted",'); // an event split across two chunks
        return res.end('"petId":2}\n\n');
      case 'GET /owners': {
        const page = Number(new URL(req.url!, 'http://x').searchParams.get('page'));
        return json(200, page === 1 ? [{ name: 'Ann' }, { name: 'Bo' }] : page === 2 ? [{ name: 'Cy' }] : []);
      }
      case 'GET /visits': {
        const cursor = new URL(req.url!, 'http://x').searchParams.get('cursor');
        return json(200, cursor === 'c2' ? { items: [{ id: 'v3' }], next_cursor: null } : { items: [{ id: 'v1' }, { id: 'v2' }], next_cursor: 'c2' });
      }
      case 'POST /search':
        res.writeHead(204);
        return res.end();
      case 'GET /health':
        res.writeHead(200, { 'content-type': 'text/plain' });
        return res.end('ok');
      default:
        res.writeHead(404);
        return res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  api = await import(pathToFileURL(join(out, 'index.ts')).href);
  drift = await import(pathToFileURL(join(out, 'drift.ts')).href);
  api.configure({
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    headers: () => ({ authorization: 'Bearer test-token' }),
  });
});

after(() => {
  server?.close();
});

test('writes one small set of files, then nothing when nothing changed', async () => {
  assert.deepEqual(first.written, [
    'client.ts',
    'drift-runtime.ts',
    'drift.ts',
    'index.ts',
    'kiln.snapshot.json',
    'mock-runtime.ts',
    'mocks.ts',
    'queries.ts',
    'runtime.ts',
    'types.ts',
    'zod.ts',
  ]);
  assert.deepEqual(first.changes, []);

  const before = readFileSync(join(out, 'client.ts'), 'utf8');
  const second = await generate(config, { cwd: root });
  assert.deepEqual(second.written, []);
  assert.deepEqual(second.removed, []);
  assert.equal(readFileSync(join(out, 'client.ts'), 'utf8'), before);
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(before), 'no timestamps in the output');
});

test('check mode reports stale output without writing', async () => {
  const path = join(out, 'types.ts');
  const good = readFileSync(path, 'utf8');
  writeFileSync(path, `${good}// edited by hand\n`);
  const checked = await generate(config, { cwd: root, check: true });
  assert.deepEqual(checked.written, ['types.ts']);
  assert.notEqual(readFileSync(path, 'utf8'), good, 'check mode left the file alone');
  await generate(config, { cwd: root });
  assert.equal(readFileSync(path, 'utf8'), good);
});

test('generated code compiles under strict TypeScript and narrows correctly', () => {
  writeFileSync(join(out, 'usage.ts'), USAGE);
  writeFileSync(join(out, 'usage-query.ts'), USAGE_QUERY);
  writeFileSync(join(out, 'usage-zod.ts'), USAGE_ZOD);
  writeFileSync(join(out, 'tsconfig.json'), JSON.stringify(TSCONFIG));
  // Strict with every usage file, then non-strict without them: the output must compile in both kinds of project.
  const loose = { compilerOptions: { ...TSCONFIG.compilerOptions, strict: false }, include: ['*.ts'], exclude: ['usage*.ts'] };
  writeFileSync(join(out, 'tsconfig.loose.json'), JSON.stringify(loose));
  for (const project of ['tsconfig.json', 'tsconfig.loose.json']) {
    try {
      execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(out, project)], { encoding: 'utf8' });
    } catch (error) {
      assert.fail(`tsc (${project}) rejected the generated code:\n${(error as { stdout?: string }).stdout}`);
    }
  }
});

test('regenerating after a spec change reports what broke and removes stale files', async () => {
  const dir = join(here, '.tmp', 'evolve');
  rmSync(dir, { recursive: true, force: true });
  const spec = (extra: object) => ({
    openapi: '3.0.3',
    info: { title: 'Evolve', version: '1' },
    paths: {
      '/things': {
        get: {
          operationId: 'listThings',
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, ...extra } },
                },
              },
            },
          },
        },
      },
    },
  });
  const extraFile = { name: 'extra', generate: () => [{ path: 'nested/extra.txt', content: 'hello' }] };
  const run = (doc: object, plugins?: Config['plugins']) => {
    writeFileSync(join(here, '.tmp', 'evolve.json'), JSON.stringify(doc));
    return generate({ input: join(here, '.tmp', 'evolve.json'), output: dir, plugins }, { cwd: root });
  };

  await run(spec({ label: { type: 'string' } }));
  const { types, client, drift: driftPlugin } = await import('../src/index.ts');
  const withExtra = await run(spec({ label: { type: 'string' } }), [types(), client(), driftPlugin(), extraFile]);
  assert.deepEqual(withExtra.written, ['kiln.snapshot.json', 'nested/extra.txt']);

  const next = await run(spec({}));
  assert.deepEqual(next.removed, ['nested/extra.txt']);
  assert.ok(!existsSync(join(dir, 'nested', 'extra.txt')));
  assert.deepEqual(next.changes, [
    { level: 'breaking', operation: 'listThings', where: 'response 200 → label', message: 'property removed' },
  ]);
});

test('requests: path, query arrays, headers, JSON bodies', async () => {
  seen.length = 0;
  const list = await api.listPets({ query: { limit: 2, tags: ['a', 'b c'], status: undefined }, headers: { 'X-Trace-Id': 't-1' } });
  assert.deepEqual(list.data, [cat]);
  assert.equal(seen[0]!.url, '/pets?limit=2&tags=a&tags=b+c');
  assert.equal(seen[0]!.headers['x-trace-id'], 't-1');
  assert.equal(seen[0]!.headers.authorization, 'Bearer test-token');

  const created = await api.createPet({ body: { name: 'Rex', kind: 'cat' } });
  assert.equal(created.status, 201);
  assert.equal(created.data.name, 'Rex');
  assert.equal(seen[1]!.headers['content-type'], 'application/json');
  assert.equal(seen[1]!.body, '{"name":"Rex","kind":"cat"}');
});

test('bracket encoding for nested query parameters and form bodies, as the spec asks', async () => {
  seen.length = 0;
  await api.searchPets({
    query: {
      filter: { status: 'sold', age: { gte: 3 } },
      expand: ['owner', 'tags'],
      ids: [1, 2],
      sizes: ['s', 'm'],
      colors: ['red', 'blue'],
    },
    body: { name: 'Rex & co', tags: ['a', 'b'], labels: ['x', 'y'], address: { city: 'Oslo' } },
  });
  assert.equal(
    decodeURIComponent(seen[0]!.url),
    '/search?filter[status]=sold&filter[age][gte]=3&expand[0]=owner&expand[1]=tags&ids=1&ids=2&sizes=s,m&colors=red|blue',
  );
  assert.equal(seen[0]!.headers['content-type'], 'application/x-www-form-urlencoded;charset=UTF-8');
  assert.equal(
    decodeURIComponent(seen[0]!.body),
    'name=Rex+&+co&tags[0]=a&tags[1]=b&labels=x&labels=y&address[city]=Oslo',
  );
  assert.match(seen[0]!.body, /^name=Rex\+%26\+co&/, 'values are escaped');
});

test('responses: typed errors, empty, text, binary, multipart and unwrap', async () => {
  const missing = await api.getPet({ path: { petId: 404 } });
  assert.deepEqual([missing.ok, missing.status, missing.error.title], [false, 404, 'No such pet']);
  await assert.rejects(api.unwrap(api.getPet({ path: { petId: 404 } })), (error: any) => {
    return error instanceof api.ApiError && error.status === 404 && error.error.title === 'No such pet';
  });
  assert.deepEqual(await api.unwrap(api.getPet({ path: { petId: 1 } })), cat);

  const gone = await api.deletePetsByPetId({ path: { petId: 1 } });
  assert.deepEqual([gone.ok, gone.status, gone.data], [true, 204, undefined]);
  assert.equal(await api.unwrap(api.getHealth()), 'ok');

  const photo: Blob = await api.unwrap(api.downloadPhoto({ path: { petId: 1 } }));
  assert.deepEqual([...new Uint8Array(await photo.arrayBuffer())], [1, 2, 3]);

  seen.length = 0;
  const upload = await api.uploadPhoto({ path: { petId: 1 }, body: { file: new Blob(['PNGDATA']), caption: 'hello' } });
  assert.equal(upload.data.url, 'https://img.test/1.png');
  assert.match(seen[0]!.headers['content-type']!, /^multipart\/form-data; boundary=/);
  assert.match(seen[0]!.body, /name="caption"\r\n\r\nhello/);
  assert.match(seen[0]!.body, /name="file"[\s\S]*PNGDATA/);
});

test('server-sent events arrive as a typed async iterator, even when split across chunks', async () => {
  const events = [];
  for await (const event of await api.unwrap(api.streamEvents())) events.push(event);
  assert.deepEqual(events, [
    { type: 'created', petId: 1 },
    { type: 'deleted', petId: 2 },
  ]);
});

test('query options drive a real TanStack QueryClient, including pagination', async () => {
  const { MutationObserver, QueryClient } = await import('@tanstack/query-core');
  const queries: any = await import(pathToFileURL(join(out, 'queries.ts')).href);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  assert.deepEqual(queries.getPetQueryKey({ path: { petId: 1 } }), ['getPet', { path: { petId: 1 } }]);
  assert.deepEqual(await queryClient.fetchQuery(queries.getPetQuery({ path: { petId: 1 } })), cat);
  await assert.rejects(queryClient.fetchQuery(queries.getPetQuery({ path: { petId: 404 } })), /status 404/);

  const owners = await queryClient.fetchInfiniteQuery({ ...queries.listOwnersInfiniteQuery(), pages: 5 });
  assert.deepEqual(owners.pages.map((page: any) => page.length), [2, 1, 0]);
  assert.deepEqual(owners.pageParams, [1, 2, 3]);

  const visits = await queryClient.fetchInfiniteQuery({ ...queries.listVisitsInfiniteQuery(), pages: 5 });
  assert.deepEqual(visits.pages.flatMap((page: any) => page.items.map((item: any) => item.id)), ['v1', 'v2', 'v3']);
  assert.deepEqual(visits.pageParams, [undefined, 'c2']);

  const observer: any = new MutationObserver(queryClient, queries.createPetMutation());
  const created = await observer.mutate({ body: { name: 'Rex', kind: 'dog' } });
  assert.equal(created.name, 'Rex');
  queryClient.clear();
});

test('zod schemas accept real responses and reject wrong ones', async () => {
  const schemas: any = await import(pathToFileURL(join(out, 'zod.ts')).href);
  assert.deepEqual(schemas.Pet.parse(cat), cat);
  assert.equal(schemas.Pet.safeParse({ ...cat, kind: 'fish' }).success, false);
  assert.equal(schemas.Pet.safeParse({ ...cat, id: 'one' }).success, false);
  assert.equal(schemas.Pet.safeParse({ ...cat, tag: null, owner: null }).success, true);
  const tree = { value: 'a', children: [{ value: 'b', children: [] }] };
  assert.deepEqual(schemas.TreeNode.parse(tree), tree);
  assert.equal(schemas.TreeNode.safeParse({ value: 'a', children: [{ value: 1 }] }).success, false);
  assert.equal(schemas.Account.safeParse({ id: '1', email: 'a@b.test' }).success, true, 'write-only password is not expected back');
  // Request forms: read-only properties are not part of them, write-only ones are, through references too.
  assert.equal(schemas.AccountWritable.safeParse({ email: 'a@b.test', password: 'secret' }).success, true);
  assert.equal(schemas.AccountWritable.safeParse({ email: 'a@b.test' }).success, false, 'password is required in a request');
  assert.equal(schemas.TeamWritable.safeParse({ name: 'A', members: [{ email: 'a@b.test', password: 'secret' }] }).success, true);
  assert.equal(schemas.TeamWritable.safeParse({ name: 'A', members: [{ email: 'a@b.test' }] }).success, false);
});

test('the mock fetch answers every operation with data that matches the spec', async () => {
  const mock: any = await import(pathToFileURL(join(out, 'mocks.ts')).href);
  const reports: any[] = [];
  drift.enableDriftDetection((report: unknown) => reports.push(report));
  const options = { fetch: mock.mockFetch(), baseUrl: 'http://mock.test/api' };

  const pet = await api.getPet({ path: { petId: 7 } }, options);
  assert.deepEqual([pet.status, pet.data.kind, pet.data.name, typeof pet.data.id], [200, 'cat', 'name', 'number']);
  assert.equal((await api.getTree(options)).data.value, 'value');
  assert.equal((await api.deletePetsByPetId({ path: { petId: 7 } }, options)).status, 204);
  assert.equal(await api.unwrap(api.getHealth(options)), 'string');
  assert.equal((await api.createTeam({ body: { name: 'A', members: [] } }, options)).status, 201);
  for await (const event of await api.unwrap(api.streamEvents(options))) assert.equal(event.type, 'created');
  assert.deepEqual((await api.listPets({}, options)).data, [mock.mockData('getPet')]);
  assert.equal(reports.length, 0, `mock data drifted from the spec: ${JSON.stringify(reports)}`);
  api.configure({ onResult: undefined });

  // Every operation's example passes the same check the drift detector applies to a live API.
  const { check } = await import(pathToFileURL(join(out, 'drift-runtime.ts')).href);
  let checked = 0;
  for (const route of mock.routes) {
    const node = drift.manifest.operations[route.id][route.status];
    if (!node) continue;
    assert.deepEqual(check(mock.mockData(route.id), node, drift.manifest.schemas), [], route.id);
    checked++;
  }
  assert.ok(checked >= 10);

  const seenByHandler: any[] = [];
  const custom = mock.mockFetch({
    getPet: (request: any) => (request.params.petId === '404' ? { status: 404, body: { title: 'Gone' } } : undefined),
    createPet: (request: any) => {
      seenByHandler.push(request.body);
      return { body: { ...cat, name: request.body.name } };
    },
  });
  const missing = await api.getPet({ path: { petId: 404 } }, { fetch: custom });
  assert.deepEqual([missing.ok, missing.status, missing.error.title], [false, 404, 'Gone']);
  assert.equal((await api.getPet({ path: { petId: 1 } }, { fetch: custom })).data.name, 'name');
  assert.equal((await api.createPet({ body: { name: 'Rex', kind: 'cat' } }, { fetch: custom })).data.name, 'Rex');
  assert.deepEqual(seenByHandler, [{ name: 'Rex', kind: 'cat' }]);
  assert.equal((await custom('http://x/unknown')).status, 404);
});

test('drift detection reports where the live API disagrees with the spec', async () => {
  const reports: any[] = [];
  drift.enableDriftDetection((report: unknown) => reports.push(report));

  await api.getPet({ path: { petId: 1 } });
  await api.listPets();
  assert.equal(reports.length, 0, 'responses that match the spec are silent');

  await api.getPet({ path: { petId: 99 } });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].operation, 'getPet');
  assert.deepEqual(
    reports[0].issues.map((issue: any) => `${issue.path} ${issue.kind}`).sort(),
    ['$.id type', '$.name missing', '$.secret undocumented', '$.status enum'],
  );

  await api.getPet({ path: { petId: 500 } });
  assert.deepEqual(reports[1].issues, [
    { path: '$', kind: 'status', message: 'status 500 is not in the spec for this operation' },
  ]);
  api.configure({ onResult: undefined });
});
