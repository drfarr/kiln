import type { Operation } from '../ir.ts';
import type { Plugin } from '../plugin.ts';

function route(op: Operation) {
  const success = op.responses.find((response) => /^2\d\d$/.test(response.status));
  const kind = success?.kind === 'sse' && success.schema?.kind === 'string' ? 'sse-text' : (success?.kind ?? 'empty');
  return { id: op.id, method: op.method.toUpperCase(), path: op.path, status: success ? Number(success.status) : 200, kind };
}

/**
 * Emits `mocks.ts` and `mock-runtime.ts`: a mock `fetch` that answers every operation
 * with example data built from the spec. The examples are built at run time from the
 * drift plugin's schema table, so this adds almost nothing to the output.
 * Needs the `client` and `drift` plugins.
 */
export function mocks(): Plugin {
  return {
    name: 'mocks',
    generate({ model, importPath, template }) {
      const routes = model.operations.map(route);
      const ids = model.operations.map((op) => `'${op.id}'`);
      const content =
        `import { manifest } from '${importPath('drift')}';\n` +
        `import { createMockFetch, example, type MockHandler, type MockOptions, type MockRoute } from '${importPath('mock-runtime')}';\n\n` +
        `export type { MockHandler, MockOptions, MockReply, MockRequest } from '${importPath('mock-runtime')}';\n\n` +
        `export type OperationId =\n  | ${ids.length ? ids.join('\n  | ') : 'never'};\n\n` +
        `export const routes: MockRoute[] = JSON.parse(\n  ${JSON.stringify(JSON.stringify(routes))},\n);\n\n` +
        `/**\n * A \`fetch\` that answers from the spec: \`configure({ fetch: mockFetch() })\`.\n` +
        ` * Pass handlers to change single operations: \`mockFetch({ getPet: () => ({ status: 404 }) })\`.\n` +
        ` * Pass the client's base URL to answer 404 outside it: \`mockFetch({}, { baseUrl })\`.\n */\n` +
        `export function mockFetch(overrides: Partial<Record<OperationId, MockHandler>> = {}, options: MockOptions = {}): typeof fetch {\n` +
        `  return createMockFetch(manifest, routes, overrides, options);\n}\n\n` +
        `/** The example body an operation answers with by default. */\n` +
        `export function mockData(id: OperationId): unknown {\n` +
        `  const found = routes.find((candidate) => candidate.id === id);\n` +
        `  const node = found && manifest.operations[id]?.[String(found.status)];\n` +
        `  return node ? example(node, manifest.schemas) : undefined;\n}\n`;
      return [
        { path: 'mock-runtime.ts', content: template('mock-runtime.ts') },
        { path: 'mocks.ts', content },
      ];
    },
  };
}
