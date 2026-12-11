import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { client, findCallSites, findUsages, generate, query, types } from '../src/index.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = join(root, 'test/.tmp/usages');
const FILES: Record<string, string> = {
  'renamed.ts': "import { getPet as fetchPet } from './api';\n\nexport const load = () => fetchPet({ path: { petId: 1 } });\n",
  'namespace.ts': "import * as api from './api';\n\nexport const load = () => api.getPet({ path: { petId: 1 } });\n",
  'barrel.ts': "export { getPet as petById, listPets } from './api';\n",
  'via-barrel.ts': "import { petById } from './barrel';\n\nexport const load = () => petById({ path: { petId: 2 } });\n",
  'queries.ts': "import { getPetQuery } from './api/queries';\n\nexport const options = getPetQuery({ path: { petId: 1 } });\n",
  'shorthand.js': "import { getPet } from './api';\n\nexport const handlers = { getPet };\n",
  'tsconfig.json': '{ "compilerOptions": { "module": "ESNext", "moduleResolution": "Bundler", "strict": true } }',
  // None of these is the generated function.
  'unrelated.ts': "// getPet is mentioned here only in a comment\nexport function getPet() {\n  return 'a different getPet';\n}\nexport const text = 'getPet';\n",
  'widget.vue': "<script setup>\nimport { getPet } from './api';\nconst pet = await getPet({ path: { petId: 1 } });\n</script>\n",
};

test('usages are found by symbol: through renames, namespaces, re-exports and query options', async () => {
  rmSync(app, { recursive: true, force: true });
  mkdirSync(app, { recursive: true });
  await generate({ input: 'test/fixtures/petshop.yaml', output: join(app, 'api'), plugins: [types(), client(), query()] }, { cwd: root });
  for (const [name, content] of Object.entries(FILES)) writeFileSync(join(app, name), content);

  const { sites, exact } = await findUsages(app, ['getPet', 'deletePetsByPetId'], join(app, 'api'));
  assert.equal(exact, true);
  assert.deepEqual(
    sites.get('getPet')!.map((site) => `${relative(app, site.file)}:${site.line}`),
    [
      'barrel.ts:1',
      'namespace.ts:3',
      'queries.ts:1',
      'queries.ts:3',
      'renamed.ts:1',
      'renamed.ts:3',
      'shorthand.js:1',
      'shorthand.js:3',
      'via-barrel.ts:1',
      'via-barrel.ts:3',
      'widget.vue:2',
      'widget.vue:3',
    ],
  );
  assert.equal(sites.get('getPet')!.find((site) => site.file.endsWith('via-barrel.ts') && site.line === 3)!.text, 'export const load = () => petById({ path: { petId: 2 } });');
  assert.equal(sites.has('deletePetsByPetId'), false, 'an operation nobody calls has no sites');

  // Where the project's settings cannot resolve the generated code, the answer is a text search, not silence.
  writeFileSync(join(app, 'tsconfig.json'), '{ "compilerOptions": { "module": "NodeNext", "moduleResolution": "NodeNext" } }');
  const fallback = await findUsages(app, ['getPet'], join(app, 'api'));
  assert.equal(fallback.exact, false);
  assert.ok(fallback.sites.get('getPet')!.length > 0);

  // The text search, for comparison: it reports the comment, the unrelated function and the string, and misses the renames.
  const text = await findCallSites(app, ['getPet'], [join(app, 'api')]);
  const textFiles = new Set(text.get('getPet')!.map((site) => relative(app, site.file)));
  assert.ok(textFiles.has('unrelated.ts'));
  assert.ok(!textFiles.has('via-barrel.ts'));
});
