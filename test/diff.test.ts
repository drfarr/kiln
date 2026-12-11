import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { diffModels, findCallSites, formatChanges, loadSpec, parseSpec, type Change } from '../src/index.ts';

// Raw OpenAPI is untyped, and the tests edit it freely.
type Doc = any;

const raw = await loadSpec('test/fixtures/petshop.yaml');
const base = parseSpec(raw);
const changed = (edit: (doc: Doc) => void): Change[] => {
  const doc: Doc = structuredClone(raw);
  edit(doc);
  return diffModels(base, parseSpec(doc));
};
const has = (changes: Change[], level: string, operation: string, pattern: RegExp) =>
  assert.ok(
    changes.some((c) => c.level === level && c.operation === operation && pattern.test(`${c.where}: ${c.message}`)),
    `expected ${level} for ${operation} matching ${pattern}\n${formatChanges(changes)}`,
  );

test('identical specs have no changes', () => {
  assert.deepEqual(changed(() => {}), []);
});

test('removing a response property is breaking for every operation that returns it', () => {
  const changes = changed((doc) => delete doc.components.schemas.PetBase.properties.meta);
  has(changes, 'breaking', 'getPet', /response 200 → meta: property removed/);
  has(changes, 'breaking', 'listPets', /response 200 → \[\]\.meta: property removed/);
  // The same property is also part of a request body.
  has(changes, 'breaking', 'updatePet', /body → meta: property removed/);
});

test('direction matters: the same edit is breaking one way and safe the other', () => {
  const changes = changed((doc) => doc.components.schemas.Status.enum.push('pending'));
  has(changes, 'warning', 'getPet', /response 200 → status: enum value added: "pending"/);
  has(changes, 'info', 'listPets', /query\.status: enum value added/);
  assert.ok(!changes.some((c) => c.level === 'breaking'));

  const required = changed((doc) => doc.components.schemas.NewPet.required.push('tag'));
  has(required, 'breaking', 'createPet', /body → tag: now required/);

  const optional = changed((doc) => (doc.components.schemas.Problem.required = []));
  has(optional, 'breaking', 'getPet', /response 404 → title: may now be missing/);
});

test('parameters, bodies and responses', () => {
  const changes = changed((doc) => {
    doc.paths['/pets'].get.parameters.push({ name: 'shop', in: 'query', required: true, schema: { type: 'string' } });
    doc.paths['/pets'].get.parameters[0].schema.type = 'string';
    delete doc.paths['/pets/{petId}'].get.responses['404'];
    doc.paths['/health'].get.responses['200'].content = { 'application/json': { schema: { type: 'object' } } };
    doc.components.schemas.Owner.properties.name.nullable = true;
  });
  has(changes, 'breaking', 'listPets', /query\.shop: new required parameter/);
  has(changes, 'breaking', 'listPets', /query\.limit: type changed: integer → string/);
  has(changes, 'warning', 'getPet', /response 404: response removed/);
  has(changes, 'breaking', 'getHealth', /response 200: content changed: text → json/);
  has(changes, 'breaking', 'getPet', /response 200 → owner\.name: can now be null/);
});

test('renames, removals and additions of operations', () => {
  const changes = changed((doc) => {
    doc.paths['/pets/{petId}'].get.operationId = 'fetchPet';
    delete doc.paths['/tree'];
    doc.paths['/shops'] = { get: { operationId: 'listShops', responses: { '200': { description: 'OK' } } } };
  });
  has(changes, 'breaking', 'getPet', /GET \/pets\/\{petId\}: renamed to fetchPet/);
  has(changes, 'breaking', 'getTree', /operation removed/);
  has(changes, 'info', 'listShops', /operation added/);
  assert.ok(!changes.some((c) => c.operation === 'fetchPet'), 'a rename is reported once, on the old name');
});

test('restructuring a schema without changing its shape is not a change', () => {
  const changes = changed((doc) => {
    const { PetBase } = doc.components.schemas;
    doc.components.schemas.Named = { type: 'object', required: ['name'], properties: { name: PetBase.properties.name } };
    delete PetBase.properties.name;
    PetBase.required = ['id'];
    doc.components.schemas.PetBase = { allOf: [{ $ref: '#/components/schemas/Named' }, PetBase] };
  });
  assert.deepEqual(changes, []);
});

test('call sites of broken operations are found and reported', async () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '.tmp', 'app');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(dir, 'page.ts'), "import { getPet } from './api';\n\nconst pet = await getPet({ path: { petId: 1 } });\nconst getPets = 1;\n");
  writeFileSync(join(dir, 'node_modules', 'x', 'index.js'), 'getPet()');

  const changes = changed((doc) => delete doc.components.schemas.PetBase.properties.meta);
  const sites = await findCallSites(dir, ['getPet']);
  assert.deepEqual(sites.get('getPet')?.map((site) => site.line), [1, 3]);

  const report = formatChanges(changes, sites, dir);
  assert.match(report, /^\d+ breaking, 0 warning, 0 info/);
  assert.match(report, /Call sites to check for getPet \(2\):\n {2}page\.ts:1 /);
});
