import type { Operation, ParamLocation, SchemaNode } from '../ir.ts';
import type { Plugin } from '../plugin.ts';
import { jsdoc, printType, type PrintOptions } from '../print.ts';
import { writableNames } from '../variants.ts';
import { inputParams, operationNames, type OperationNames } from './shared.ts';

const GROUPS: Array<[key: string, location: ParamLocation]> = [
  ['path', 'path'],
  ['query', 'query'],
  ['headers', 'header'],
];

function operation(op: Operation, options: PrintOptions, input: PrintOptions, names: OperationNames): string {
  const { args: argsName, result: resultName } = names;

  const fields: string[] = [];
  let anyRequired = false;
  for (const [key, location] of GROUPS) {
    const params = inputParams(op, location);
    if (!params.length) continue;
    const required = params.some((param) => param.required);
    anyRequired ||= required;
    const shape: SchemaNode = {
      kind: 'object',
      additional: null,
      properties: params.map((param) => ({
        name: param.name,
        required: param.required,
        schema:
          param.description && !param.schema.description
            ? { ...param.schema, description: param.description }
            : param.schema,
      })),
    };
    fields.push(`  ${key}${required ? '' : '?'}: ${printType(shape, '  ', input)};`);
  }
  if (op.body) {
    anyRequired ||= op.body.required;
    fields.push(`  body${op.body.required ? '' : '?'}: ${printType(op.body.schema, '  ', input)};`);
  }

  const variants: string[] = [];
  const kinds: string[] = [];
  let hasOk = false;
  let hasErr = false;
  for (const response of op.responses) {
    const code = /^\d{3}$/.test(response.status) ? Number(response.status) : undefined;
    const ok = code !== undefined ? code >= 200 && code < 300 : response.status === '2XX';
    const kind = response.kind === 'sse' && response.schema?.kind === 'string' ? 'sse-text' : response.kind;
    const schema = response.schema ? printType(response.schema, '    ', options) : 'unknown';
    const data =
      kind === 'empty'
        ? 'undefined'
        : kind === 'text'
          ? 'string'
          : kind === 'binary'
            ? 'Blob'
            : kind === 'sse-text'
              ? 'AsyncIterable<string>'
              : kind === 'sse'
                ? `AsyncIterable<${schema}>`
                : schema;
    variants.push(`$rt.${ok ? 'Ok' : 'Err'}<${code ?? 'number'}, ${data}>`);
    kinds.push(`${code ?? JSON.stringify(response.status)}: '${kind}'`);
    if (ok) hasOk = true;
    else hasErr = true;
  }
  // The spec says nothing about these, so the types say nothing either.
  if (!hasOk) variants.unshift('$rt.Ok<number, unknown>');
  if (!hasErr) variants.push('$rt.Err<number, unknown>');

  const styles: Record<string, string> = {};
  for (const name of op.body?.deep ?? []) styles[name] = 'deep';
  for (const param of op.params) if (param.in === 'query' && param.style) styles[param.name] = param.style;
  const styleList = Object.keys(styles)
    .sort()
    .map((name) => `${JSON.stringify(name)}: '${styles[name]}'`);
  const hasArgs = fields.length > 0;
  const signature = hasArgs
    ? `args: ${argsName}${anyRequired ? '' : ' = {}'}, init?: $rt.RequestOptions`
    : 'init?: $rt.RequestOptions';
  const spec = [
    `id: '${op.id}'`,
    `method: '${op.method.toUpperCase()}'`,
    `path: ${JSON.stringify(op.path)}`,
    op.body && `body: '${op.body.kind}'`,
    styleList.length && `styles: { ${styleList.join(', ')} }`,
    `responses: { ${kinds.join(', ')} }`,
  ]
    .filter(Boolean)
    .join(', ');
  const doc = jsdoc([
    op.summary,
    op.description !== op.summary && op.description,
    `\`${op.method.toUpperCase()} ${op.path}\``,
    op.deprecated && '@deprecated',
  ]);

  return [
    hasArgs && `export type ${argsName} = {\n${fields.join('\n')}\n};`,
    `export type ${resultName} =\n  | ${variants.join('\n  | ')};`,
    `${doc}export function ${op.id}(${signature}): Promise<${resultName}> {\n` +
      `  return $rt.request({ ${spec} }, ${hasArgs ? 'args' : 'undefined'}, init);\n}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Emits `client.ts` (one standalone, tree-shakeable function per operation),
 * `runtime.ts` (the fetch wrapper) and `index.ts`. Needs the `types` plugin.
 */
export function client(): Plugin {
  return {
    name: 'client',
    generate({ model, importPath, template }) {
      const writable = writableNames(model);
      const options: PrintOptions = { ref: (name) => `$types.${name}` };
      const input: PrintOptions = { mode: 'write', ref: (name) => `$types.${writable.get(name) ?? name}` };
      const names = operationNames(model);
      const blocks = model.operations.map((op) => operation(op, options, input, names.get(op.id)!));
      const head =
        `import * as $rt from '${importPath('runtime')}';\n` +
        `import type * as $types from '${importPath('types')}';\n`;
      const index =
        `export * from '${importPath('client')}';\n` +
        `export * from '${importPath('runtime')}';\n` +
        `export type * as Schemas from '${importPath('types')}';\n`;
      return [
        { path: 'runtime.ts', content: template('runtime.ts') },
        { path: 'client.ts', content: `${[head.trimEnd(), ...blocks].join('\n\n')}\n` },
        { path: 'index.ts', content: index },
      ];
    },
  };
}
