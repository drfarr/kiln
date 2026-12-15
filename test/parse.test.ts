import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type ApiModel, bundle, loadSpec, parseSpec, printType } from '../src/index.ts';

const rawPetshop: any = await loadSpec('test/fixtures/petshop.yaml');
const petshop = parseSpec(rawPetshop);
const typeOf = (model: ApiModel, name: string) => {
  const entry = model.schemas.find((schema) => schema.name === name);
  assert.ok(entry, `schema ${name} exists`);
  return printType(entry.schema);
};
const minimal = (schemas: Record<string, unknown>, openapi = '3.1.0') =>
  parseSpec({ openapi, info: { title: 't', version: '1' }, paths: {}, components: { schemas } });

test('discriminated unions are tagged from the mapping', () => {
  assert.equal(typeOf(petshop, 'Pet'), '(Cat & { kind: "cat" }) | (Dog & { kind: "dog" })');
});

test('allOf keeps named parents and merges inline members', () => {
  assert.equal(typeOf(petshop, 'Cat'), 'PetBase & {\n  kind: "cat";\n  indoor?: boolean;\n}');
});

test('an allOf member that only lists `required` makes the inherited property required', () => {
  assert.equal(typeOf(petshop, 'PetPatch'), 'PetBase & {\n  tag: string | null;\n}');
});

test('3.0 nullable, nullable refs through allOf, and string maps', () => {
  const base = typeOf(petshop, 'PetBase');
  assert.match(base, /tag\?: string \| null;/);
  assert.match(base, /owner\?: Owner \| null;/);
  assert.match(base, /meta\?: Record<string, string>;/);
});

test('oneOf and anyOf constrain the same value, including null alternatives', () => {
  const model = minimal({
    Both: { oneOf: [{ type: 'string' }, { type: 'number' }], anyOf: [{ const: 'x' }, { const: 1 }] },
    Restricted: { oneOf: [{ type: 'string' }, { type: 'null' }], anyOf: [{ const: 'x' }] },
  });
  assert.equal(typeOf(model, 'Both'), '(string | number) & ("x" | 1)');
  assert.equal(typeOf(model, 'Restricted'), '(string | null) & "x"');
});

test('an empty enum allows no values, unlike a null-only enum', () => {
  const model = minimal({ Empty: { enum: [] }, NullOnly: { enum: [null] } });
  assert.equal(typeOf(model, 'Empty'), 'never');
  assert.equal(typeOf(model, 'NullOnly'), 'null');
});

test('recursive schemas stay references', () => {
  assert.equal(typeOf(petshop, 'TreeNode'), '{\n  value: string;\n  children?: Array<TreeNode>;\n}');
});

test('schema names become safe identifiers and never shadow globals', () => {
  const names = petshop.schemas.map((schema) => schema.name);
  assert.ok(names.includes('WeirdNameV2'));
  assert.ok(names.includes('ErrorModel'));
  assert.ok(!names.includes('Error'));
  assert.match(typeOf(petshop, 'WeirdNameV2'), /"content-type"\?: string;/);
});

test('operations get stable ids, merged parameters and classified bodies', () => {
  const ids = petshop.operations.map((op) => op.id);
  assert.deepEqual(ids, [...ids].sort());
  assert.ok(ids.includes('deletePetsByPetId'), 'an id is derived when operationId is missing');

  const list = petshop.operations.find((op) => op.id === 'listPets')!;
  assert.deepEqual(
    list.params.map((param) => `${param.in}:${param.name}`),
    ['header:X-Trace-Id', 'query:limit', 'query:status', 'query:tags'],
  );
  assert.deepEqual(
    list.responses.map((response) => [response.status, response.kind]),
    [
      ['200', 'json'],
      ['default', 'json'],
    ],
  );

  const kinds = Object.fromEntries(petshop.operations.map((op) => [op.id, op.responses[0]?.kind]));
  assert.equal(petshop.operations.find((op) => op.id === 'uploadPhoto')!.body?.kind, 'multipart');
  assert.equal(kinds.downloadPhoto, 'binary');
  assert.equal(kinds.streamEvents, 'sse');
  assert.equal(kinds.getHealth, 'text');
  assert.equal(kinds.deletePetsByPetId, 'empty');
  assert.deepEqual(petshop.warnings, []);
});

test('operation ids that are reserved only in strict mode, as every ES module is, are escaped too', () => {
  const words = ['implements', 'interface', 'package', 'private', 'protected', 'public'];
  const paths = Object.fromEntries(
    words.map((word) => [`/${word}`, { get: { operationId: word, responses: { 204: { description: 'ok' } } } }]),
  );
  const model = parseSpec({ openapi: '3.1.0', info: { title: 't', version: '1' }, paths });
  assert.deepEqual(
    model.operations.map((op) => op.id),
    words.map((word) => `${word}_`),
  );
});

test('operation ids that collide after escaping a reserved word get distinct names', () => {
  const responses = { 204: { description: 'ok' } };
  const paths = {
    '/a': { get: { operationId: 'package', responses } },
    '/b': { get: { operationId: 'package_', responses } },
  };
  const model = parseSpec({ openapi: '3.1.0', info: { title: 't', version: '1' }, paths });
  assert.deepEqual(
    model.operations.map((op) => [op.path, op.id]),
    [
      ['/a', 'package_'],
      ['/b', 'package_2'],
    ],
  );
});

test('OpenAPI 3.1: type arrays, null in anyOf, const and multi-type unions', () => {
  const model = minimal({
    A: { type: ['string', 'null'] },
    B: { anyOf: [{ $ref: '#/components/schemas/A' }, { type: 'null' }] },
    C: { const: 'fixed' },
    D: { type: ['string', 'integer'] },
    E: { type: 'object', properties: { a: { enum: ['x', null] } }, additionalProperties: false },
    F: { oneOf: [{ type: 'string' }, { type: 'number' }], description: 'Either' },
  });
  assert.equal(typeOf(model, 'A'), 'string | null');
  assert.equal(typeOf(model, 'B'), 'A | null');
  assert.equal(typeOf(model, 'C'), '"fixed"');
  assert.equal(typeOf(model, 'D'), 'string | number');
  assert.equal(typeOf(model, 'E'), '{\n  a?: "x" | null;\n}');
  assert.equal(typeOf(model, 'F'), 'string | number');
});

test('3.1 tuples are typed as arrays of their items, closed or not', () => {
  const pair = [{ type: 'string' }, { type: 'number' }];
  const model = minimal({
    Closed: { type: 'array', prefixItems: pair, items: false },
    Open: { type: 'array', prefixItems: pair },
    Rest: { type: 'array', prefixItems: pair, items: { type: 'boolean' } },
    AnyRest: { type: 'array', prefixItems: pair, items: true },
    Empty: { type: 'array', items: false },
  });
  assert.equal(typeOf(model, 'Closed'), 'Array<string | number>');
  assert.equal(typeOf(model, 'Open'), 'Array<string | number>');
  assert.equal(typeOf(model, 'Rest'), 'Array<string | number | boolean>');
  assert.equal(typeOf(model, 'AnyRest'), 'Array<unknown>');
  assert.equal(typeOf(model, 'Empty'), 'Array<never>', 'items: false with no prefix allows only an empty array');
});

test('a discriminator without a mapping uses the schema names as tags', () => {
  const model = minimal({
    Shape: {
      oneOf: [{ $ref: '#/components/schemas/Circle' }, { $ref: '#/components/schemas/Square' }],
      discriminator: { propertyName: 'type' },
    },
    Circle: { type: 'object', properties: { type: { type: 'string' }, r: { type: 'number' } } },
    Square: { type: 'object', properties: { type: { type: 'string' }, side: { type: 'number' } } },
  });
  assert.equal(typeOf(model, 'Shape'), '(Circle & { type: "Circle" }) | (Square & { type: "Square" })');
});

test('a discriminator tag is not applied to a variant that is not an object', () => {
  const model = minimal({
    Content: {
      oneOf: [{ $ref: '#/components/schemas/Listing' }, { $ref: '#/components/schemas/File' }],
      discriminator: {
        propertyName: 'type',
        mapping: { array: '#/components/schemas/Listing', file: '#/components/schemas/File' },
      },
    },
    Listing: { type: 'array', items: { type: 'string' } },
    File: { type: 'object', properties: { size: { type: 'integer' } } },
  });
  assert.equal(typeOf(model, 'Content'), 'Listing | (File & { type: "file" })');
});

test('the same spec in a different order produces the same model', () => {
  const shuffled = structuredClone(rawPetshop);
  shuffled.paths = Object.fromEntries(Object.entries(rawPetshop.paths).reverse());
  shuffled.components.schemas = Object.fromEntries(Object.entries(rawPetshop.components.schemas).reverse());
  assert.deepEqual(parseSpec(shuffled), petshop);
});

test('transform hooks rename and filter without a plugin', () => {
  const model = parseSpec(rawPetshop, {
    operationName: (op) => (op.operationId === 'getPet' ? 'fetchPet' : undefined),
    schemaName: (name) => (name === 'Problem' ? 'ApiProblem' : undefined),
    filter: (op) => op.path !== '/health',
  });
  const ids = model.operations.map((op) => op.id);
  assert.ok(ids.includes('fetchPet') && !ids.includes('getPet') && !ids.includes('getHealth'));
  assert.ok(model.schemas.some((schema) => schema.name === 'ApiProblem'));
});

test('unsupported input fails with a clear message', () => {
  assert.throws(() => parseSpec({ info: {} }), /Not an OpenAPI document/);
  assert.throws(() => minimal({ A: { $ref: './other.yaml#/A' } }), /External \$ref found/);
  assert.throws(() => minimal({ A: { $ref: '#/components/schemas/Missing/x' } }), /Unresolved \$ref/);
});

test('multi-file specs: other files are pulled in and their schemas become named types', async () => {
  const model = parseSpec(await loadSpec('test/fixtures/multi/openapi.yaml'));
  assert.deepEqual(
    model.schemas.map((schema) => schema.name),
    ['Circle', 'Local', 'Owner', 'Pet', 'Problem', 'Shape', 'ShapeByMappingOnly', 'Square', 'Triangle'],
  );
  assert.equal(typeOf(model, 'Shape'), '(Circle & { kind: "circle" }) | (Square & { kind: "square" })');
  assert.equal(
    typeOf(model, 'Triangle'),
    '{\n  base: number;\n}',
    'a file named only in a discriminator mapping is pulled in',
  );
  assert.equal(typeOf(model, 'Pet'), '{\n  name: string;\n  owner?: Owner;\n  friends?: Array<Pet>;\n}');
  assert.equal(typeOf(model, 'Owner'), '{\n  name?: string;\n  pets?: Array<Pet>;\n}');
  assert.equal(
    typeOf(model, 'Local'),
    '{\n  problem?: Problem;\n  example?: Owner;\n}',
    'a property called "example" is still a schema',
  );

  const [list] = model.operations;
  assert.equal(list!.id, 'listPets');
  assert.deepEqual(
    list!.params.map((param) => `${param.in}:${param.name}`),
    ['query:limit'],
  );
  assert.deepEqual(
    list!.responses.map((response) => [response.status, response.schema && printType(response.schema)]),
    [
      ['200', 'Array<Pet>'],
      ['default', 'Problem'],
    ],
  );
  assert.deepEqual(model.warnings, []);
});

test('a remote spec cannot make kiln read local files', async () => {
  const remote = { openapi: '3.0.3', paths: {}, components: { schemas: { A: { $ref: 'file:///etc/hosts' } } } };
  await assert.rejects(
    bundle(remote, 'https://example.com/openapi.json', async () => ({})),
    /Refusing non-http \$ref/,
  );
  const relative = { openapi: '3.0.3', paths: {}, components: { schemas: { A: { $ref: '../../secrets.yaml' } } } };
  const read: string[] = [];
  await bundle(relative, 'https://example.com/a/b/openapi.json', async (location) => {
    read.push(location);
    return { type: 'string' };
  });
  assert.deepEqual(read, ['https://example.com/secrets.yaml'], 'relative refs stay on the remote host');
});

test('Swagger 2.0 specs are converted and parsed like OpenAPI 3', async () => {
  const model = parseSpec(await loadSpec('test/fixtures/swagger2.yaml'));
  assert.deepEqual(model.warnings, []);
  assert.deepEqual(
    model.schemas.map((schema) => schema.name),
    ['Owner', 'Pet', 'Problem'],
  );
  assert.equal(
    typeOf(model, 'Pet'),
    '{\n  id?: number;\n  name: string;\n  type?: "cat" | "dog";\n  nickname?: string | null;\n  owner?: Owner;\n}',
  );

  const op = (id: string) => model.operations.find((operation) => operation.id === id)!;
  const responses = (id: string) => op(id).responses.map((r) => [r.status, r.kind, r.schema && printType(r.schema)]);

  assert.deepEqual(
    op('listPets').params.map((param) => [param.name, param.style, printType(param.schema)]),
    [
      ['ids', undefined, 'Array<number>'],
      ['limit', undefined, 'number'],
      ['sort', 'pipe', 'Array<string>'],
      ['status', undefined, '"available" | "sold"'],
      ['tags', 'csv', 'Array<string>'],
    ],
  );
  assert.deepEqual(responses('listPets'), [
    ['200', 'json', 'Array<Pet>'],
    ['default', 'json', 'Problem'],
  ]);

  assert.deepEqual(
    [op('createPet').body?.kind, op('createPet').body?.required, printType(op('createPet').body!.schema)],
    ['json', true, 'Pet'],
  );
  assert.deepEqual(
    op('getPet').params.map((param) => `${param.in}:${param.name}:${param.required}`),
    ['path:petId:true'],
  );
  assert.deepEqual(responses('getPet'), [
    ['200', 'json', 'Pet'],
    ['404', 'json', 'Problem'],
  ]);

  const form = op('updatePetWithForm');
  assert.deepEqual(
    [form.body?.kind, printType(form.body!.schema)],
    ['form', '{\n  name: string;\n  status?: string;\n}'],
  );
  assert.deepEqual(
    form.params.map((param) => param.name),
    ['petId'],
    'path-level parameters still apply',
  );

  const upload = op('uploadPhoto');
  assert.deepEqual(
    [upload.body?.kind, printType(upload.body!.schema)],
    ['multipart', '{\n  caption?: string;\n  file: Blob;\n}'],
  );
  assert.deepEqual(responses('downloadPhoto'), [['200', 'binary', undefined]]);
});
