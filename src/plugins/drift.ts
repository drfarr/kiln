import type { SchemaNode } from '../ir.ts';
import type { Plugin } from '../plugin.ts';

type Compact = Record<string, unknown>;

/** The only formats the mock generator has realistic values for. Others are not worth the bytes. */
const MOCK_FORMATS = new Set([
  'date-time', 'date', 'time', 'duration', 'email', 'uuid', 'uri', 'url', 'hostname', 'ipv4', 'ipv6', 'byte',
]);

/**
 * Shrinks a schema to the few facts the runtime checker needs. Mirrors `DriftNode` in the template.
 * With `forMocks`, formats and examples are kept too: only the mock generator reads them.
 */
export function compact(node: SchemaNode, forMocks = false): Compact {
  const nullable = node.nullable ? { n: 1 } : {};
  const example = forMocks && 'example' in node && node.example !== undefined ? { e: node.example } : {};
  const inner = (child: SchemaNode) => compact(child, forMocks);
  switch (node.kind) {
    case 'unknown':
    case 'never':
    case 'binary':
      return { t: 'any' };
    case 'null':
      return { t: 'null' };
    case 'boolean':
      return { t: 'boolean', ...example, ...nullable };
    case 'string':
      return { t: 'string', ...(forMocks && node.format && MOCK_FORMATS.has(node.format) ? { f: node.format } : {}), ...example, ...nullable };
    case 'number':
      return { t: 'number', ...(node.integer ? { int: 1 } : {}), ...example, ...nullable };
    case 'literal':
      return { t: 'enum', v: [node.value], ...nullable };
    case 'enum':
      return { t: 'enum', v: node.values, ...nullable };
    case 'array':
      return { t: 'array', items: inner(node.items), ...nullable };
    case 'object':
      return {
        t: 'object',
        props: Object.fromEntries(node.properties.map((prop) => [prop.name, inner(prop.schema)])),
        req: node.properties.filter((prop) => prop.required).map((prop) => prop.name),
        extra: node.additional !== null,
        ...nullable,
      };
    case 'union':
      return {
        t: 'union',
        of: node.variants.map((variant) => {
          const tags = variant.kind === 'ref' && !variant.nullable ? node.discriminator?.mapping[variant.name] : undefined;
          if (!tags?.length) return inner(variant);
          // The discriminator tag is part of the contract even when the variant's own schema does not declare it.
          const property = node.discriminator!.property;
          const tag = { t: 'object', props: { [property]: { t: 'enum', v: tags } }, req: [property], extra: false };
          return { t: 'all', of: [inner(variant), tag] };
        }),
        ...nullable,
      };
    case 'intersection':
      return { t: 'all', of: node.parts.map(inner), ...nullable };
    case 'ref':
      return { t: 'ref', name: node.name, ...nullable };
  }
}

/**
 * Emits `drift.ts` and `drift-runtime.ts`. Call `enableDriftDetection()` in
 * development and every JSON response is checked against the spec.
 * Needs the `client` plugin.
 */
export function drift(): Plugin {
  return {
    name: 'drift',
    generate({ model, plugins, importPath, template }) {
      const forMocks = plugins.includes('mocks');
      const manifest = {
        schemas: Object.fromEntries(model.schemas.map(({ name, schema }) => [name, compact(schema, forMocks)])),
        operations: Object.fromEntries(
          model.operations.map((op) => [
            op.id,
            Object.fromEntries(
              op.responses.map((response) => [
                response.status,
                // Event streams are kept too: the mock plugin builds its example events from them.
                (response.kind === 'json' || response.kind === 'sse') && response.schema ? compact(response.schema, forMocks) : null,
              ]),
            ),
          ]),
        ),
      };
      // JSON.parse of one string is far cheaper for both tsc and the JS engine than a huge object literal.
      const content =
        `import { watchDrift, type DriftReport, type Manifest } from '${importPath('drift-runtime')}';\n\n` +
        `export type { DriftIssue, DriftReport } from '${importPath('drift-runtime')}';\n\n` +
        `export const manifest: Manifest = JSON.parse(\n  ${JSON.stringify(JSON.stringify(manifest))},\n);\n\n` +
        `/** Development only. Reports every response that does not match the spec. */\n` +
        `export function enableDriftDetection(onDrift?: (report: DriftReport) => void): void {\n` +
        `  watchDrift(manifest, onDrift);\n}\n`;
      return [
        { path: 'drift-runtime.ts', content: template('drift-runtime.ts') },
        { path: 'drift.ts', content },
      ];
    },
  };
}
