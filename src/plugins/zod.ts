import type { ApiModel, SchemaNode } from '../ir.ts';
import { propKey } from '../naming.ts';
import type { Plugin } from '../plugin.ts';
import { walkSchema, writableNames } from '../variants.ts';

const literal = (value: unknown) => JSON.stringify(value);

/** Dependencies first, so a schema can use the ones it references directly. Cycles fall back to z.lazy. */
function dependencyOrder(model: ApiModel): string[] {
  const schemas = new Map(model.schemas.map((entry) => [entry.name, entry.schema]));
  const done = new Set<string>();
  const visiting = new Set<string>();
  const order: string[] = [];
  const visit = (name: string) => {
    const schema = schemas.get(name);
    if (!schema || done.has(name) || visiting.has(name)) return;
    visiting.add(name);
    const refs: string[] = [];
    walkSchema(schema, (node) => {
      if (node.kind === 'ref') refs.push(node.name);
    });
    for (const ref of refs) visit(ref);
    visiting.delete(name);
    done.add(name);
    order.push(name);
  };
  for (const { name } of model.schemas) visit(name);
  return order;
}

/** `ready` holds the schemas already declared. `lazy` collects the ones that had to be referenced before that. */
interface Scope {
  ready: Set<string>;
  lazy: Set<string>;
  /** Set while printing request forms: maps a schema to the name of its request form. */
  write?: Map<string, string>;
}

function zodOf(node: SchemaNode, scope: Scope, indent: string): string {
  const base = core(node, scope, indent);
  return node.nullable && node.kind !== 'null' && node.kind !== 'unknown' ? `${base}.nullable()` : base;
}

function core(node: SchemaNode, scope: Scope, indent: string): string {
  switch (node.kind) {
    case 'unknown':
    case 'never':
    case 'null':
    case 'boolean':
    case 'string':
      return `z.${node.kind}()`;
    case 'number':
      return node.integer ? 'z.number().int()' : 'z.number()';
    case 'binary':
      return 'z.instanceof(Blob)';
    case 'literal':
      return `z.literal(${literal(node.value)})`;
    case 'enum':
      if (node.values.length === 1) return `z.literal(${literal(node.values[0])})`;
      if (node.values.every((value) => typeof value === 'string')) return `z.enum([${node.values.map(literal).join(', ')}])`;
      return `z.union([${node.values.map((value) => `z.literal(${literal(value)})`).join(', ')}])`;
    case 'ref':
    {
      const name = scope.write?.get(node.name) ?? node.name;
      if (scope.ready.has(name)) return name;
      scope.lazy.add(name);
      return `z.lazy(() => ${name})`;
    }
    case 'array':
      return `z.array(${zodOf(node.items, scope, indent)})`;
    case 'object': {
      // As in the types: a response has no write-only properties, a request has no read-only ones.
      const visible = node.properties.filter((prop) => (scope.write ? !prop.readOnly : !prop.writeOnly));
      if (!visible.length) {
        return `z.record(z.string(), ${node.additional ? zodOf(node.additional, scope, indent) : 'z.never()'})`;
      }
      const inner = `${indent}  `;
      const lines = visible.map(
        (prop) => `${inner}${propKey(prop.name)}: ${zodOf(prop.schema, scope, inner)}${prop.required ? '' : '.optional()'},`,
      );
      return `z.object({\n${lines.join('\n')}\n${indent}})${node.additional ? '.catchall(z.unknown())' : ''}`;
    }
    case 'union': {
      const parts = node.variants.map((variant) => {
        const schema = zodOf(variant, scope, indent);
        const tags = variant.kind === 'ref' && !variant.nullable ? node.discriminator?.mapping[variant.name] : undefined;
        if (!tags?.length) return schema;
        const tag = tags.length === 1 ? `z.literal(${literal(tags[0])})` : `z.enum([${tags.map(literal).join(', ')}])`;
        return `z.intersection(${schema}, z.object({ ${propKey(node.discriminator!.property)}: ${tag} }))`;
      });
      const unique = [...new Set(parts)];
      return unique.length === 1 ? unique[0]! : `z.union([${unique.join(', ')}])`;
    }
    case 'intersection':
      return node.parts
        .map((part) => zodOf(part, scope, indent))
        .reduce((left, right) => `z.intersection(${left}, ${right})`);
  }
}

export interface ZodOptions {
  /**
   * Annotate every schema with its generated type, so TypeScript proves the two agree.
   * Off by default because it is slow on big specs (about 10 s of type-checking for Stripe's 1,500 schemas).
   * Recursive schemas are always annotated: TypeScript needs that to type them at all.
   */
  strict?: boolean;
}

/**
 * Emits `zod.ts`: one Zod schema per API schema, for validating responses, forms
 * and anything else at runtime. Needs `zod` v4 and the `types` plugin.
 */
export function zod(options: ZodOptions = {}): Plugin {
  return {
    name: 'zod',
    generate({ model, importPath }) {
      const schemas = new Map(model.schemas.map((entry) => [entry.name, entry.schema]));
      const scope: Scope = { ready: new Set(), lazy: new Set() };
      const built: Array<[name: string, source: string]> = [];
      for (const name of dependencyOrder(model)) {
        built.push([name, zodOf(schemas.get(name)!, scope, '')]);
        scope.ready.add(name);
      }
      // Request forms come after every response form, so they can use any of them directly.
      const writable = writableNames(model);
      const order = built.map(([name]) => name);
      for (const name of order) {
        const requestName = writable.get(name);
        if (!requestName) continue;
        built.push([requestName, zodOf(schemas.get(name)!, { ...scope, write: writable }, '')]);
        scope.ready.add(requestName);
      }
      const blocks = built.map(([name, source]) => {
        const annotation = options.strict || scope.lazy.has(name) ? `: z.ZodType<$types.${name}>` : '';
        return `export const ${name}${annotation} = ${source};`;
      });
      const head = `import { z } from 'zod';\nimport type * as $types from '${importPath('types')}';`;
      return [{ path: 'zod.ts', content: `${[head, ...blocks].join('\n\n')}\n` }];
    },
  };
}
