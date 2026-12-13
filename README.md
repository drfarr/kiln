<p align="center">
  <img src=".github/logo.png" alt="kiln logo: a smiling brick kiln" width="180">
</p>

# kiln

[![npm](https://img.shields.io/npm/v/@dan.farr/kiln)](https://www.npmjs.com/package/@dan.farr/kiln)

Generate a typed TypeScript client from your OpenAPI spec, and know the moment the API changes underneath you.

- **See what a spec change breaks.** Every regeneration prints a changelog (breaking, warning, info) and the exact lines in your code that call anything that broke.
- **Catch drift between the spec and the live API.** One call in development and every JSON response is checked against the spec.

## Features

- Reads OpenAPI 3.0, 3.1 and Swagger 2.0, including multi-file specs.
- One standalone, tree-shakeable function per operation, with every documented status typed.
- A fetch runtime of 2.0 kB gzipped, with no dependencies.
- Optional generators for TanStack Query v5, pagination iterators, Zod schemas and a mock `fetch`.
- Deterministic output in a fixed number of files, however large the spec.
- A `--check` mode and a spec diff command for CI.
- A plugin API for generating anything else from the parsed spec.

## Quick start

```bash
npm install --save-dev @dan.farr/kiln
```

```bash
npx kiln generate --input openapi.yaml --output src/api
```

Needs Node 22.18 or later. The package is `@dan.farr/kiln`; the command it installs is `kiln`.

Then call the API with the generated functions:

```ts
import { configure, getPet, listPets, unwrap } from './api';

configure({ baseUrl: 'https://api.example.com', headers: () => ({ authorization: `Bearer ${token}` }) });

// Every documented status is typed. No try/catch needed.
const result = await getPet({ path: { petId: 1 } });
if (result.ok) result.data;                      // Pet
else if (result.status === 404) result.error;    // Problem

// Or get the data and throw ApiError on any error response.
const pets = await unwrap(listPets({ query: { limit: 10 } }));
```

## What a regeneration looks like

```text
API changes since the last generation: 2 breaking, 1 warning, 0 info

  BREAKING  getPet  response 200 → meta: property removed
  BREAKING  listPets  query.limit: now required
  WARNING   getPet  response 200 → status: enum value added: "pending"

Call sites to check for listPets (2):
  src/page.ts:1  import { getPet, listPets } from './api';
  src/page.ts:4  export const all = () => listPets({ query: { limit: 10 } });
```

With TypeScript installed in your project, call sites are found by symbol, not by text: renamed imports, `import * as api`, re-exports and the generated query options are followed, and comments or unrelated functions with the same name are left out. Without it, or in `.vue`, `.svelte` and `.astro` files, it is a text search.

Changes are judged from the caller's side, so direction matters: a new enum value is safe in a request and a warning in a response; a property becoming optional is safe in a request and breaking in a response.

## Generators

`types`, `client` and `drift` run by default. Add the others with `--plugins types,client,drift,query,pages,zod,mocks` or in the config.

### drift: is the API still what the spec says?

```ts
import { enableDriftDetection } from './api/drift';

if (import.meta.env.DEV) enableDriftDetection();
// [kiln] API drift in getPet (status 200):
//   $.id: expected number, got string
//   $.name: required by the spec but missing
//   $.secret: returned by the API but not in the spec
```

### query: TanStack Query v5

Plain option objects with no import from TanStack, so one file serves the React, Vue, Svelte and Solid adapters.

```ts
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { createPetMutation, getPetQuery, listOwnersInfiniteQuery } from './api/queries';

const pet = useQuery(getPetQuery({ path: { petId: 1 } }));
const owners = useInfiniteQuery(listOwnersInfiniteQuery());
const create = useMutation(createPetMutation());
```

Infinite queries are generated wherever the pagination style is recognisable from the spec: a `page` or `offset` parameter with a list response, a string or numeric cursor parameter with a `next_cursor`-style field, or Stripe's `starting_after` with `has_more`. On GitHub that is 169 operations, on Stripe 124.

### pages: every page, or every item, in a loop

For each operation with a recognisable pagination style (the same ones as above), an async iterator over its pages and one over its items. No dependencies.

```ts
import { listOwnersItems, listOwnersPages } from './api/pages';

for await (const owner of listOwnersItems()) console.log(owner.name);
for await (const page of listOwnersPages({ query: { limit: 50 } })) console.log(page.length);
```

A walk starts from the page or cursor in `args.query` when you pass one, keeps your other query parameters on every request, and throws `ApiError` on an error response.

### zod

```ts
import { Pet } from './api/zod';

const pet = Pet.parse(json); // typed as Pet
```

Schemas with read-only or write-only properties also get a request form, for validating forms before sending: `AccountWritable.parse(formValues)`.

`zod({ strict: true })` annotates every schema with its generated type, so the compiler proves they agree. It is off by default because it adds about 10 s of type-checking on Stripe. Zod itself needs `strict: true` in your tsconfig.

### mocks

A mock `fetch` that answers every operation with example data built from the spec. No service worker, no dependencies.

Values are realistic: a string uses the spec's `example` or `default`, then its `format`, then its property name, so `email` is `user@example.com` and `created_at` is a timestamp. Numbers and booleans use the spec's example too.

```ts
import { configure } from './api';
import { mockFetch } from './api/mocks';

configure({ fetch: mockFetch() });
configure({ fetch: mockFetch({ getPet: ({ params }) => ({ status: 404, body: { title: `No pet ${params.petId}` } }) }) });
```

Pass the client's base URL as the second argument and the mock matches only under it, so a path the spec does not have answers 404:

```ts
const baseUrl = 'https://api.example.com/v1';
configure({ baseUrl, fetch: mockFetch({}, { baseUrl }) });
```

## Commands

| Command | What it does |
| --- | --- |
| `kiln generate` | Generate, then report API changes since the last run. |
| `kiln generate --check` | Write nothing; exit 1 if the output is stale. For CI. |
| `kiln diff old.yaml new.yaml [--src dir]` | Compare two specs; exit 1 if breaking. |

## Config

`kiln.config.ts` (optional; `--input` and `--output` are enough):

```ts
import { client, defineConfig, drift, query, types, zod } from '@dan.farr/kiln';

export default defineConfig({
  input: './openapi.yaml',
  output: './src/api',
  importExtension: '',            // '.js' for Node ESM
  plugins: [types(), client(), drift(), query(), zod()],
  transform: {
    // Change one name without writing a plugin.
    operationName: (op) => (op.operationId === 'pets_list_v2' ? 'listPets' : undefined),
    filter: (op) => !op.tags.includes('internal'),
  },
});
```

## What it generates

A fixed number of files, however large the spec:

| File | From | Contents |
| --- | --- | --- |
| `types.ts` | types | One type per schema, plus a `…Writable` form where read-only properties exist. |
| `client.ts`, `index.ts` | client | One standalone function per operation (tree-shakeable). |
| `runtime.ts` | client | The fetch wrapper: 2.0 kB gzipped, no dependencies. |
| `drift.ts`, `drift-runtime.ts` | drift | Drift detection. Not imported by the client, so it stays out of production bundles. |
| `queries.ts` | query | Query, infinite-query and mutation options. |
| `pages.ts` | pages | Async iterators over the pages and items of paginated operations. |
| `zod.ts` | zod | One Zod schema per API schema. |
| `mocks.ts`, `mock-runtime.ts` | mocks | The mock `fetch`. Reuses the drift schema table, so it adds little. |
| `kiln.snapshot.json` | always | The parsed API. Commit it: the next run diffs against it. |

Output is deterministic: no timestamps, sorted, and reordering the spec changes nothing. Each client function compiles to about 270 bytes of JavaScript before minifying.

## Spec features handled

- OpenAPI 3.0 and 3.1: `nullable`, `type: [x, 'null']`, `const`, `anyOf` with null.
- Swagger 2.0: converted on load, including body and form parameters, file uploads and collection formats.
- Multi-file specs: `$ref`s and discriminator mappings to other files and URLs are pulled in, and their schemas become named types.
- `allOf`, including members that only list `required`.
- `oneOf`/`anyOf` with discriminators, with or without a mapping.
- `readOnly` and `writeOnly`: left out of request and response types respectively, through references too.
- Recursive schemas, `additionalProperties`, odd schema names.
- JSON, multipart, form, text and binary bodies; server-sent events as a typed async iterator.
- Query styles: repeated keys, comma, pipe and space separated, and brackets (`filter[status]=x`, `expand[0]=a`), for form bodies too.

## Plugins

A plugin is a function from the parsed model to files:

```ts
import type { Plugin } from '@dan.farr/kiln';

export const routes = (): Plugin => ({
  name: 'routes',
  generate: ({ model }) => [
    { path: 'routes.txt', content: model.operations.map((op) => `${op.method} ${op.path}`).join('\n') },
  ],
});
```

## Performance

Measured on two large public specs with all six generators on:

| Spec | Operations | Schemas | Generate | Compile output (strict `tsc`) |
| --- | --- | --- | --- | --- |
| GitHub | 1,294 | 1,021 | 0.4 s | 4.4 s, 0 errors |
| Stripe | 612 | 1,538 | 0.3 s | 3.0 s, 0 errors |

- **Verified against a live API.** Calls to the GitHub API return typed data with no drift reported, the generated Zod schemas accept the live responses, and a generated infinite query pages through a real list.
- **Generators agree with each other.** Across the GitHub and Stripe specs, all 2,571 mock responses pass the drift checker and all 3,559 mock schema values are accepted by their Zod schema.

## Development

Needs Node 22.18 or later.

```bash
npm test
```

To repeat the real-spec runs, put OpenAPI JSON files in `test/.tmp/real/specs/`, then:

```bash
sh test/real.sh
```

```bash
node test/real-check.ts
```

```bash
node test/real-live.ts
```

## Release

Releases are cut by CI. Bump the version in a pull request; when it merges to `main`, the Release workflow sees a version with no `v*` tag, runs the checks, publishes to npm, then tags the commit and publishes a GitHub release with generated notes and the tarball attached. Pushes that do not change the version release nothing.

```bash
npm version patch --no-git-tag-version
```

A version with a suffix, such as `1.0.0-rc.1`, goes to the npm `next` tag and is marked as a pre-release on GitHub.

CI publishes with the `NPM_TOKEN` repository secret, a granular npm token with "Bypass two-factor authentication" ticked. With a token that lacks it, the version is staged instead and becomes installable once a maintainer approves it, under Staged Packages on npmjs.com or with the stage id printed by the workflow's "Publish to npm" step:

```bash
npx -y npm@latest stage approve <stage-id>
```
