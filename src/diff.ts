import type { ApiModel, ObjectNode, Operation, Property, SchemaNode } from './ir.ts';

/**
 * breaking: code calling the generated client stops compiling or starts failing.
 * warning: code keeps compiling but may meet a case it does not handle.
 * info: safe.
 */
export type Level = 'breaking' | 'warning' | 'info';

export interface Change {
  level: Level;
  /** The generated function this affects. */
  operation: string;
  /** Where in the operation, for example `response 200 → owner.name`. */
  where: string;
  message: string;
}

type Direction = 'request' | 'response';
export type Schemas = Map<string, SchemaNode>;

interface Context {
  before: Schemas;
  after: Schemas;
  seen: Set<string>;
  add: (level: Level, where: string, message: string) => void;
}

const RANK: Record<Level, number> = { breaking: 0, warning: 1, info: 2 };

const route = (op: Operation) => `${op.method.toUpperCase()} ${op.path}`;

function describe(node: SchemaNode): string {
  switch (node.kind) {
    case 'ref':
      return node.name;
    case 'number':
      return node.integer ? 'integer' : 'number';
    case 'literal':
      return JSON.stringify(node.value);
    case 'enum': {
      const shown = node.values.slice(0, 5).map((value) => JSON.stringify(value));
      return shown.join(' | ') + (node.values.length > 5 ? ' | …' : '');
    }
    case 'array':
      return `${describe(node.items)}[]`;
    case 'union':
      return node.variants.slice(0, 4).map(describe).join(' | ') + (node.variants.length > 4 ? ' | …' : '');
    case 'intersection':
      return node.parts.map(describe).join(' & ');
    default:
      return node.kind;
  }
}

/** Follows refs, merges intersections of objects into one object, and treats a literal as a one-value enum. */
export function resolve(node: SchemaNode, schemas: Schemas, depth = 0): { node: SchemaNode; nullable: boolean } {
  let nullable = false;
  let current = node;
  for (let hops = 0; hops < 50; hops++) {
    if (current.nullable) nullable = true;
    if (current.kind !== 'ref') break;
    const target = schemas.get(current.name);
    if (!target) return { node: { kind: 'unknown' }, nullable };
    current = target;
  }
  if (current.kind === 'literal') return { node: { kind: 'enum', values: [current.value] }, nullable };
  if (current.kind === 'intersection' && depth < 20) {
    const props = new Map<string, Property>();
    let additional: SchemaNode | null = null;
    for (const part of current.parts) {
      const resolved = resolve(part, schemas, depth + 1).node;
      if (resolved.kind !== 'object') return { node: current, nullable };
      for (const prop of resolved.properties) {
        props.set(prop.name, { ...prop, required: prop.required || Boolean(props.get(prop.name)?.required) });
      }
      additional ??= resolved.additional;
    }
    const merged: ObjectNode = { kind: 'object', properties: [...props.values()], additional };
    return { node: merged, nullable };
  }
  return { node: current, nullable };
}

const isPrimitive = (node: SchemaNode) => node.kind === 'string' || node.kind === 'number' || node.kind === 'boolean';

function compare(a: SchemaNode, b: SchemaNode, dir: Direction, loc: string, path: string, ctx: Context): void {
  const where = path ? `${loc} → ${path}` : loc;

  // Each pair of named schemas is checked once per operation and direction. This also ends recursion.
  if (a.kind === 'ref' && b.kind === 'ref') {
    const key = `${dir}:${a.name}:${b.name}`;
    if (ctx.seen.has(key)) return;
    ctx.seen.add(key);
  }

  const left = resolve(a, ctx.before);
  const right = resolve(b, ctx.after);
  if (left.nullable !== right.nullable) {
    if (dir === 'response') ctx.add(right.nullable ? 'breaking' : 'info', where, right.nullable ? 'can now be null' : 'can no longer be null');
    else ctx.add(right.nullable ? 'info' : 'breaking', where, right.nullable ? 'now accepts null' : 'no longer accepts null');
  }

  const x = left.node;
  const y = right.node;
  if (x.kind !== y.kind) {
    const change = `${describe(a)} → ${describe(b)}`;
    if (x.kind === 'unknown' || y.kind === 'unknown') ctx.add('warning', where, `type changed: ${change}`);
    else if (x.kind === 'enum' && isPrimitive(y)) ctx.add(dir === 'response' ? 'warning' : 'info', where, `no longer an enum: ${change}`);
    else if (isPrimitive(x) && y.kind === 'enum') ctx.add(dir === 'request' ? 'breaking' : 'info', where, `now restricted to ${describe(b)}`);
    else ctx.add('breaking', where, `type changed: ${change}`);
    return;
  }

  switch (x.kind) {
    case 'number': {
      const next = y as typeof x;
      if (x.integer === next.integer) break;
      if (next.integer) ctx.add(dir === 'request' ? 'breaking' : 'info', where, 'number → integer');
      else ctx.add(dir === 'response' ? 'warning' : 'info', where, 'integer → number');
      break;
    }
    case 'string': {
      const next = y as typeof x;
      if (x.format !== next.format) ctx.add('info', where, `format changed: ${x.format ?? 'none'} → ${next.format ?? 'none'}`);
      break;
    }
    case 'enum': {
      const next = y as typeof x;
      const show = (values: unknown[]) => values.map((value) => JSON.stringify(value)).join(', ');
      const removed = x.values.filter((value) => !next.values.includes(value));
      const added = next.values.filter((value) => !x.values.includes(value));
      if (removed.length) ctx.add(dir === 'request' ? 'breaking' : 'info', where, `enum value removed: ${show(removed)}`);
      if (added.length) ctx.add(dir === 'response' ? 'warning' : 'info', where, `enum value added: ${show(added)}`);
      break;
    }
    case 'array':
      compare(x.items, (y as typeof x).items, dir, loc, `${path}[]`, ctx);
      break;
    case 'object': {
      const next = new Map((y as typeof x).properties.map((prop) => [prop.name, prop]));
      const previous = new Set(x.properties.map((prop) => prop.name));
      for (const prop of x.properties) {
        const propPath = path ? `${path}.${prop.name}` : prop.name;
        const at = `${loc} → ${propPath}`;
        const now = next.get(prop.name);
        if (!now) {
          ctx.add('breaking', at, 'property removed');
          continue;
        }
        if (prop.required !== now.required) {
          if (dir === 'request') ctx.add(now.required ? 'breaking' : 'info', at, now.required ? 'now required' : 'now optional');
          else ctx.add(now.required ? 'info' : 'breaking', at, now.required ? 'now always present' : 'may now be missing');
        }
        compare(prop.schema, now.schema, dir, loc, propPath, ctx);
      }
      for (const prop of next.values()) {
        if (previous.has(prop.name)) continue;
        const at = `${loc} → ${path ? `${path}.${prop.name}` : prop.name}`;
        if (dir === 'request' && prop.required) ctx.add('breaking', at, 'new required property');
        else ctx.add('info', at, 'property added');
      }
      break;
    }
    case 'union': {
      const next = new Map((y as typeof x).variants.map((variant) => [describe(variant), variant]));
      const previous = new Set(x.variants.map(describe));
      for (const variant of x.variants) {
        const match = next.get(describe(variant));
        if (match) compare(variant, match, dir, loc, path, ctx);
        else ctx.add(dir === 'request' ? 'breaking' : 'info', where, `variant removed: ${describe(variant)}`);
      }
      for (const [name] of next) {
        if (!previous.has(name)) ctx.add(dir === 'response' ? 'warning' : 'info', where, `variant added: ${name}`);
      }
      break;
    }
    case 'intersection':
      if (describe(x) !== describe(y)) ctx.add('warning', where, `shape changed: ${describe(a)} → ${describe(b)}`);
      break;
    default:
      break;
  }
}

function diffOperation(a: Operation, b: Operation, before: Schemas, after: Schemas, out: Change[]): void {
  const add = (level: Level, where: string, message: string) => out.push({ level, operation: a.id, where, message });
  const ctx: Context = { before, after, seen: new Set(), add };

  if (route(a) !== route(b)) add('info', 'route', `moved from ${route(a)} to ${route(b)}`);

  const key = (param: { in: string; name: string }) => `${param.in}.${param.name}`;
  const nextParams = new Map(b.params.map((param) => [key(param), param]));
  const previousParams = new Set(a.params.map(key));
  for (const param of a.params) {
    const now = nextParams.get(key(param));
    if (!now) {
      add('breaking', key(param), 'parameter removed');
      continue;
    }
    if (param.required !== now.required) add(now.required ? 'breaking' : 'info', key(param), now.required ? 'now required' : 'now optional');
    compare(param.schema, now.schema, 'request', key(param), '', ctx);
  }
  for (const param of b.params) {
    if (previousParams.has(key(param))) continue;
    add(param.required ? 'breaking' : 'info', key(param), param.required ? 'new required parameter' : 'new optional parameter');
  }

  if (a.body && !b.body) add('breaking', 'body', 'request body removed');
  if (!a.body && b.body) add(b.body.required ? 'breaking' : 'info', 'body', b.body.required ? 'request body is now required' : 'optional request body added');
  if (a.body && b.body) {
    if (a.body.kind !== b.body.kind) add('breaking', 'body', `encoding changed: ${a.body.kind} → ${b.body.kind}`);
    if (a.body.required !== b.body.required) add(b.body.required ? 'breaking' : 'info', 'body', b.body.required ? 'now required' : 'now optional');
    compare(a.body.schema, b.body.schema, 'request', 'body', '', ctx);
  }

  const isSuccess = (status: string) => /^2/.test(status);
  const nextResponses = new Map(b.responses.map((response) => [response.status, response]));
  const previousResponses = new Set(a.responses.map((response) => response.status));
  for (const response of a.responses) {
    const loc = `response ${response.status}`;
    const now = nextResponses.get(response.status);
    if (!now) {
      add(isSuccess(response.status) ? 'breaking' : 'warning', loc, 'response removed');
      continue;
    }
    if (response.kind !== now.kind) {
      add('breaking', loc, `content changed: ${response.kind} → ${now.kind}`);
      continue;
    }
    if (response.schema && now.schema) compare(response.schema, now.schema, 'response', loc, '', ctx);
  }
  for (const response of b.responses) {
    if (previousResponses.has(response.status)) continue;
    add(isSuccess(response.status) ? 'warning' : 'info', `response ${response.status}`, 'response added');
  }
}

/** Lists what changed between two versions of an API, from the point of view of code calling the generated client. */
export function diffModels(previous: ApiModel, next: ApiModel): Change[] {
  const out: Change[] = [];
  const before: Schemas = new Map(previous.schemas.map((entry) => [entry.name, entry.schema]));
  const after: Schemas = new Map(next.schemas.map((entry) => [entry.name, entry.schema]));
  const previousOps = new Map(previous.operations.map((op) => [op.id, op]));
  const nextOps = new Map(next.operations.map((op) => [op.id, op]));
  const renamedTo = new Set<string>();

  for (const op of previous.operations) {
    const now = nextOps.get(op.id);
    if (now) {
      diffOperation(op, now, before, after, out);
      continue;
    }
    const renamed = next.operations.find((candidate) => route(candidate) === route(op) && !previousOps.has(candidate.id));
    if (renamed) renamedTo.add(renamed.id);
    out.push({
      level: 'breaking',
      operation: op.id,
      where: route(op),
      message: renamed ? `renamed to ${renamed.id}` : 'operation removed',
    });
  }
  for (const op of next.operations) {
    if (previousOps.has(op.id) || renamedTo.has(op.id)) continue;
    out.push({ level: 'info', operation: op.id, where: route(op), message: 'operation added' });
  }

  const unique = new Map<string, Change>();
  for (const change of out) unique.set(`${change.level}|${change.operation}|${change.where}|${change.message}`, change);
  return [...unique.values()].sort(
    (a, b) =>
      RANK[a.level] - RANK[b.level] ||
      (a.operation < b.operation ? -1 : a.operation > b.operation ? 1 : 0) ||
      (a.where < b.where ? -1 : a.where > b.where ? 1 : 0),
  );
}
