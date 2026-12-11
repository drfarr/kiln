import { resolve, type Schemas } from '../diff.ts';
import type { Operation, Property } from '../ir.ts';
import { propKey, unique } from '../naming.ts';
import type { Plugin } from '../plugin.ts';
import { jsdoc } from '../print.ts';
import { operationNames, type OperationNames } from './shared.ts';

interface Pagination {
  /** The query parameter that selects the page. */
  param: string;
  /** TypeScript type of the page parameter. */
  type: string;
  /** Source of the first page parameter. */
  initial: string;
  /** Source of an expression for the next page parameter, in terms of `lastPage` and `lastParam`. */
  next: string;
}

const CURSOR_PARAMS = ['cursor', 'after', 'page_token', 'pageToken', 'next_token', 'nextToken'];
const NEXT_PROPS = ['next_cursor', 'nextCursor', 'next_page_token', 'nextPageToken', 'next_token', 'nextToken', 'next', 'cursor'];
const LIST_PROPS = ['data', 'items', 'results', 'records', 'values'];

const access = (name: string) => (/^[A-Za-z_$][\w$]*$/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`);

/**
 * Recognises the common pagination conventions from the spec alone. Returns
 * undefined when unsure: a wrong guess would silently skip or repeat pages.
 */
function pagination(op: Operation, schemas: Schemas): Pagination | undefined {
  // With several success responses the page could have any of their shapes, so there is nothing safe to read.
  const successes = op.responses.filter((response) => /^2/.test(response.status));
  const success = successes.length === 1 && successes[0]!.kind === 'json' ? successes[0] : undefined;
  if (!success?.schema) return undefined;
  const body = resolve(success.schema, schemas).node;
  const kindOf = (prop: Property | undefined) => (prop ? resolve(prop.schema, schemas).node.kind : undefined);
  const query = (name: string, kind: string) => {
    const param = op.params.find((candidate) => candidate.in === 'query' && candidate.name === name);
    return param && resolve(param.schema, schemas).node.kind === kind ? param : undefined;
  };
  const props = new Map(body.kind === 'object' ? body.properties.map((prop) => [prop.name, prop]) : []);

  // Where the list of items is: the body itself, or a well-known property of it.
  let list: string | undefined;
  let listProp: Property | undefined;
  if (body.kind === 'array') list = 'lastPage';
  else {
    listProp = LIST_PROPS.map((name) => props.get(name)).find((prop) => kindOf(prop) === 'array');
    if (listProp) {
      const safe = listProp.required && !resolve(listProp.schema, schemas).nullable;
      list = safe ? `lastPage${access(listProp.name)}` : `(lastPage${access(listProp.name)} ?? [])`;
    }
  }

  // Stripe style: `starting_after` takes the id of the last item while `has_more` is true.
  if (query('starting_after', 'string') && kindOf(props.get('has_more')) === 'boolean' && list && listProp) {
    const listNode = resolve(listProp.schema, schemas).node;
    const item = listNode.kind === 'array' ? resolve(listNode.items, schemas).node : undefined;
    const id = item?.kind === 'object' ? item.properties.find((prop) => prop.name === 'id') : undefined;
    if (id && kindOf(id) === 'string') {
      return {
        param: 'starting_after',
        type: 'string | undefined',
        initial: 'undefined',
        next: `lastPage.has_more ? ${list}[${list}.length - 1]?.id : undefined`,
      };
    }
  }

  // Cursor style: the response carries the cursor for the next page.
  for (const param of CURSOR_PARAMS) {
    if (!query(param, 'string')) continue;
    const next = NEXT_PROPS.map((name) => props.get(name)).find((prop) => kindOf(prop) === 'string');
    if (next) return { param, type: 'string | undefined', initial: 'undefined', next: `lastPage${access(next.name)} ?? undefined` };
  }

  // Page-number and offset styles: stop at the first empty page.
  if (list && query('page', 'number')) {
    return { param: 'page', type: 'number', initial: '1', next: `${list}.length > 0 ? lastParam + 1 : undefined` };
  }
  if (list && query('offset', 'number')) {
    return { param: 'offset', type: 'number', initial: '0', next: `${list}.length > 0 ? lastParam + ${list}.length : undefined` };
  }
  return undefined;
}

function block(op: Operation, names: OperationNames, schemas: Schemas, taken: Set<string>): string {
  const route = `\`${op.method.toUpperCase()} ${op.path}\``;
  const params = names.hasArgs ? `args: $api.${names.args}${names.required ? '' : ' = {}'}` : '';
  const call = (args: string, init: string) =>
    `unwrap($api.${op.id}(${[names.hasArgs && args, init].filter(Boolean).join(', ')}))`;

  if (op.method !== 'get' && op.method !== 'head') {
    const name = unique(`${op.id}Mutation`, taken);
    const fn = names.hasArgs ? `(args: $api.${names.args}) => ${call('args', '')}` : `() => ${call('', '')}`;
    return (
      `${jsdoc([op.summary, `Mutation options for ${route}.`, op.deprecated && '@deprecated'])}` +
      `export const ${name} = () => ({\n  mutationKey: ['${op.id}'] as const,\n  mutationFn: ${fn},\n});`
    );
  }

  const keyName = unique(`${op.id}QueryKey`, taken);
  const queryName = unique(`${op.id}Query`, taken);
  const key = names.hasArgs ? `['${op.id}', args] as const` : `['${op.id}'] as const`;
  const out = [
    `export const ${keyName} = (${params}) => ${key};`,
    `${jsdoc([op.summary, `Query options for ${route}.`, op.deprecated && '@deprecated'])}` +
      `export const ${queryName} = (${params}) => ({\n` +
      `  queryKey: ${keyName}(${names.hasArgs ? 'args' : ''}),\n` +
      `  queryFn: ({ signal }: $Context) => ${call('args', '{ signal }')},\n});`,
  ];

  const pages = pagination(op, schemas);
  if (pages && names.hasArgs) {
    const name = unique(`${op.id}InfiniteQuery`, taken);
    const paged = `{ ...args, query: { ...args.query, ${propKey(pages.param)}: pageParam } }`;
    const usesParam = pages.next.includes('lastParam');
    out.push(
      `${jsdoc([op.summary, `Infinite query options for ${route}, paged by \`${pages.param}\`.`, op.deprecated && '@deprecated'])}` +
        `export const ${name} = (${params}) => ({\n` +
        `  queryKey: ['${op.id}', 'infinite', args] as const,\n` +
        `  initialPageParam: ${pages.initial} as ${pages.type},\n` +
        `  queryFn: ({ pageParam, signal }: $Context & { pageParam: ${pages.type} }) =>\n` +
        `    ${call(paged, '{ signal }')},\n` +
        `  getNextPageParam: (lastPage: $Data<$api.${names.result}>${usesParam ? `, _pages: unknown, lastParam: ${pages.type}` : ''}) =>\n` +
        `    ${pages.next},\n});`,
    );
  }
  return out.join('\n\n');
}

/**
 * Emits `queries.ts`: query, infinite-query and mutation options for TanStack Query v5.
 * They are plain objects with no imports from TanStack, so the same file works with the
 * React, Vue, Svelte and Solid adapters: `useQuery(getPetQuery({ path: { petId: 1 } }))`.
 * Needs the `client` plugin.
 */
export function query(): Plugin {
  return {
    name: 'query',
    generate({ model, importPath }) {
      const names = operationNames(model);
      const schemas: Schemas = new Map(model.schemas.map((entry) => [entry.name, entry.schema]));
      const taken = new Set<string>();
      const head =
        `import * as $api from '${importPath('client')}';\n` +
        `import { unwrap } from '${importPath('runtime')}';\n\n` +
        `type $Context = { signal?: AbortSignal };\n` +
        `type $Data<R> = R extends { ok: true; data: infer D } ? D : never;`;
      const blocks = model.operations.map((op) => block(op, names.get(op.id)!, schemas, taken));
      return [{ path: 'queries.ts', content: `${[head, ...blocks].join('\n\n')}\n` }];
    },
  };
}
