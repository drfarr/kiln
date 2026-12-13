import type { Schemas } from '../diff.ts';
import type { Operation } from '../ir.ts';
import { propKey, unique } from '../naming.ts';
import type { Plugin } from '../plugin.ts';
import { jsdoc } from '../print.ts';
import { access, pagination } from './pagination.ts';
import { operationNames, type OperationNames } from './shared.ts';

function block(op: Operation, names: OperationNames, schemas: Schemas, taken: Set<string>): string | undefined {
  const pages = pagination(op, schemas);
  if (!pages || !names.hasArgs) return undefined;
  const route = `\`${op.method.toUpperCase()} ${op.path}\``;
  const params = `args: $api.${names.args}${names.required ? '' : ' = {}'}, init?: RequestOptions`;
  const page = `$Data<$api.${names.result}>`;
  const param = propKey(pages.param);
  const pagesName = unique(`${op.id}Pages`, taken);
  const out = [
    `${jsdoc([op.summary, `Every page of ${route} in turn, paged by \`${pages.param}\`. Starts from \`args.query.${pages.param}\` when given. Throws \`ApiError\` on an error response.`, op.deprecated && '@deprecated'])}` +
      `export async function* ${pagesName}(${params}): AsyncGenerator<${page}, void, undefined> {\n` +
      `  let lastParam: ${pages.type} = args.query?${access(pages.param).replace(/^\[/, '.[')} ?? ${pages.initial};\n` +
      `  for (;;) {\n` +
      `    const lastPage = await unwrap($api.${op.id}({ ...args, query: { ...args.query, ${param}: lastParam } }, init));\n` +
      `    yield lastPage;\n` +
      `    const next: ${pages.type.replace(' | undefined', '')} | undefined = ${pages.next};\n` +
      `    // A server that hands back the same place again would otherwise be asked for it forever.\n` +
      `    if (next === undefined || next === lastParam) return;\n` +
      `    lastParam = next;\n` +
      `  }\n}`,
  ];
  if (pages.list) {
    const item = pages.listProp ? `NonNullable<${page}[${JSON.stringify(pages.listProp)}]>[number]` : `${page}[number]`;
    out.push(
      `${jsdoc([op.summary, `Every item of ${route} in turn, page after page: \`for await (const item of ${op.id}Items())\`.`, op.deprecated && '@deprecated'])}` +
        `export async function* ${unique(`${op.id}Items`, taken)}(${params}): AsyncGenerator<${item}, void, undefined> {\n` +
        `  for await (const lastPage of ${pagesName}(args, init)) yield* ${pages.list};\n}`,
    );
  }
  return out.join('\n\n');
}

/**
 * Emits `pages.ts`: for every operation whose pagination style is recognisable from the spec,
 * an async iterator over its pages and, where the list is found, one over its items.
 * No dependencies. Needs the `client` plugin.
 */
export function pages(): Plugin {
  return {
    name: 'pages',
    generate({ model, importPath }) {
      const names = operationNames(model);
      const schemas: Schemas = new Map(model.schemas.map((entry) => [entry.name, entry.schema]));
      const taken = new Set<string>();
      const head =
        `import * as $api from '${importPath('client')}';\n` +
        `import { unwrap, type RequestOptions } from '${importPath('runtime')}';\n\n` +
        `type $Data<R> = R extends { ok: true; data: infer D } ? D : never;`;
      const blocks = model.operations.map((op) => block(op, names.get(op.id)!, schemas, taken)).filter((text) => text !== undefined);
      // With nothing to page, the imports would be unused, which a strict project reports as an error.
      if (!blocks.length) return [{ path: 'pages.ts', content: '// No operation has a pagination style kiln recognises.\nexport {};\n' }];
      return [{ path: 'pages.ts', content: `${[head, ...blocks].join('\n\n')}\n` }];
    },
  };
}
