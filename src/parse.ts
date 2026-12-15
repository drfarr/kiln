import type {
  ApiModel,
  ApiResponse,
  Body,
  BodyKind,
  Literal,
  ObjectNode,
  Operation,
  Param,
  ParamStyle,
  Property,
  ResponseKind,
  SchemaNode,
  SecurityScheme,
} from './ir.ts';
import { camel, pascal, RESERVED_TYPES, RUNTIME_EXPORTS, unique } from './naming.ts';
import { convertSwagger2 } from './swagger2.ts';

type Raw = Record<string, any>;

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];
const LOCATIONS = ['path', 'query', 'header', 'cookie'];

export interface OperationInfo {
  method: string;
  path: string;
  operationId?: string;
  tags: string[];
}

export interface ParseOptions {
  /**
   * Rename one or all operations. Return undefined to keep the default name.
   */
  operationName?: (operation: OperationInfo) => string | undefined;
  /**
   * Rename one or all schemas. Return undefined to keep the default name.
   */
  schemaName?: (name: string) => string | undefined;
  /**
   * Return false to leave an operation out.
   */
  filter?: (operation: OperationInfo) => boolean;
}

/**
 * The raw schema of an array's items. A 3.1 tuple, where `prefixItems` types the first items and
 * `items` the rest, is typed as an array of any of them: `items: false` (no more) and no `items`
 * give the prefix alone, and `items: true` gives unknown.
 */
function itemSchema(raw: Raw): unknown {
  const prefix: unknown[] | undefined = Array.isArray(raw.prefixItems) ? raw.prefixItems : undefined;
  if (!prefix) {
    return raw.items ?? true;
  }
  if (raw.items === undefined || raw.items === false) {
    return { anyOf: prefix };
  }
  if (raw.items === true) {
    return true;
  }
  return { anyOf: [...prefix, raw.items] };
}

/**
 * How a query parameter is written when it is not the OpenAPI default (`form`, exploded). A parameter
 * given as `content` with a JSON media type is sent as one JSON value.
 */
function queryStyle(param: Raw, schema: SchemaNode): ParamStyle | undefined {
  if (param.schema === undefined) {
    const media = Object.keys(param.content ?? {})[0];
    return media && /json/i.test(media) ? 'json' : undefined;
  }
  if (param.style === 'deepObject') {
    return 'deep';
  }
  if (schema.kind === 'array' && param.style === 'pipeDelimited') {
    return 'pipe';
  }
  if (schema.kind === 'array' && param.style === 'spaceDelimited') {
    return 'space';
  }
  if (param.explode === false && (param.style === undefined || param.style === 'form')) {
    return 'csv';
  }
  return undefined;
}

export function parseSpec(doc: unknown, options: ParseOptions = {}): ApiModel {
  if (!doc || typeof doc !== 'object') {
    throw new Error('The spec is not an object.');
  }
  const root = (doc as Raw).swagger ? convertSwagger2(doc) : (doc as Raw);
  if (typeof root.openapi !== 'string' || !root.openapi.startsWith('3.')) {
    throw new Error('Not an OpenAPI document: expected "openapi: 3.x" or "swagger: 2.0".');
  }

  const warnings: string[] = [];
  const warn = (message: string) => {
    if (!warnings.includes(message)) {
      warnings.push(message);
    }
  };

  const rawSchemas: Raw = root.components?.schemas ?? {};
  const nameOf = new Map<string, string>();
  const originalOf = new Map<string, string>();
  const usedNames = new Set<string>();
  for (const key of Object.keys(rawSchemas).sort()) {
    let name = pascal(options.schemaName?.(key) ?? key);
    if (RESERVED_TYPES.has(name)) {
      name += 'Model';
    }
    name = unique(name, usedNames);
    nameOf.set(key, name);
    originalOf.set(name, key);
  }

  const deref = (ref: string): any => {
    if (!ref.startsWith('#')) {
      throw new Error(`External $ref found: ${ref}. Load the spec with loadSpec(), which pulls other files in first.`);
    }
    let node: any = root;
    for (const segment of ref.slice(1).split('/').filter(Boolean)) {
      const key = decodeURIComponent(segment).replace(/~1/g, '/').replace(/~0/g, '~');
      node = node?.[key];
    }
    if (node === undefined) {
      throw new Error(`Unresolved $ref: ${ref}`);
    }
    return node;
  };

  const resolve = (raw: any): Raw => {
    let node = raw;
    for (let hops = 0; node && typeof node.$ref === 'string'; hops++) {
      if (hops > 20) {
        throw new Error(`$ref chain is too deep or circular: ${node.$ref}`);
      }
      node = deref(node.$ref);
    }
    return node && typeof node === 'object' ? node : {};
  };

  const refName = (ref: string): string | undefined => {
    const match = /^#\/components\/schemas\/([^/]+)$/.exec(ref);
    if (!match) {
      return undefined;
    }
    return nameOf.get(decodeURIComponent(match[1]!).replace(/~1/g, '/').replace(/~0/g, '~'));
  };

  const withMeta = (node: SchemaNode, raw: Raw, nullable: boolean): SchemaNode => {
    if (typeof raw.description === 'string' && raw.description.trim()) {
      node.description = raw.description.trim();
    }
    if (raw.deprecated === true) {
      node.deprecated = true;
    }
    if (nullable) {
      node.nullable = true;
    }
    return node;
  };

  const hasShape = (raw: Raw): boolean =>
    Boolean(raw.properties) || (raw.additionalProperties !== null && typeof raw.additionalProperties === 'object');

  const objectOf = (raw: Raw, stack: string[], openWhenEmpty = true): { node: ObjectNode; dangling: string[] } => {
    const required = new Set<string>(Array.isArray(raw.required) ? raw.required : []);
    const rawProps: Raw = raw.properties && typeof raw.properties === 'object' ? raw.properties : {};
    const properties: Property[] = Object.entries<any>(rawProps).map(([name, schema]) => {
      const prop: Property = { name, required: required.has(name), schema: toSchema(schema, stack) };
      if (schema?.readOnly === true) {
        prop.readOnly = true;
      }
      if (schema?.writeOnly === true) {
        prop.writeOnly = true;
      }
      return prop;
    });
    const extra = raw.additionalProperties;
    let additional: SchemaNode | null = null;
    if (extra !== null && typeof extra === 'object') {
      additional = toSchema(extra, stack);
    } else if (extra === true || (extra === undefined && openWhenEmpty && !properties.length)) {
      additional = { kind: 'unknown' };
    }
    return {
      node: { kind: 'object', properties, additional },
      dangling: [...required].filter((name) => !(name in rawProps)),
    };
  };

  const isInlineObject = (raw: any): boolean =>
    raw !== null &&
    typeof raw === 'object' &&
    !raw.$ref &&
    !raw.allOf &&
    !raw.oneOf &&
    !raw.anyOf &&
    !raw.enum &&
    !('const' in raw) &&
    raw.nullable !== true &&
    (raw.type === 'object' ||
      (raw.type === undefined &&
        (Boolean(raw.properties) || Array.isArray(raw.required) || raw.additionalProperties !== undefined)));

  const findProp = (schemas: any[], name: string, depth = 0): any => {
    if (depth > 20) {
      return undefined;
    }
    for (const schema of schemas) {
      const raw = resolve(schema);
      if (raw.properties && name in raw.properties) {
        return raw.properties[name];
      }
      if (Array.isArray(raw.allOf)) {
        const found = findProp(raw.allOf, name, depth + 1);
        if (found !== undefined) {
          return found;
        }
      }
    }
    return undefined;
  };

  const mergeAllOf = (raw: Raw, stack: string[]): SchemaNode[] => {
    const members: any[] = raw.allOf;
    const parts: SchemaNode[] = [];
    const props = new Map<string, Property>();
    const dangling = new Set<string>();
    let additional: SchemaNode | null = null;

    const absorb = (source: Raw) => {
      const { node, dangling: missing } = objectOf(source, stack, false);
      for (const prop of node.properties) {
        const previous = props.get(prop.name);
        props.set(prop.name, { ...prop, required: prop.required || Boolean(previous?.required) });
      }
      additional ??= node.additional;
      for (const name of missing) {
        dangling.add(name);
      }
    };

    for (const member of members) {
      if (isInlineObject(member)) {
        absorb(member);
      } else {
        parts.push(toSchema(member, stack));
      }
    }
    if (hasShape(raw) || Array.isArray(raw.required)) {
      absorb(raw);
    }

    for (const name of dangling) {
      const existing = props.get(name);
      if (existing) {
        existing.required = true;
        continue;
      }
      const inherited = findProp(members, name);
      props.set(name, {
        name,
        required: true,
        schema: inherited === undefined ? { kind: 'unknown' } : toSchema(inherited, stack),
      });
    }

    if (props.size || additional) {
      parts.push({ kind: 'object', properties: [...props.values()], additional });
    }
    return parts;
  };

  const unionOf = (raw: Raw, alternatives: any[], stack: string[]): { node?: SchemaNode; nullable: boolean } => {
    let nullable = false;
    const variants: SchemaNode[] = [];
    for (const alternative of alternatives) {
      const variant = toSchema(alternative, stack);
      if (variant.kind === 'null') {
        nullable = true;
      } else {
        variants.push(variant);
      }
    }
    if (!variants.length) {
      return { nullable };
    }

    const property = raw.discriminator?.propertyName;
    if (typeof property === 'string') {
      const explicit = Object.entries<unknown>(raw.discriminator.mapping ?? {});
      const mapping: Record<string, string[]> = {};
      for (const variant of variants) {
        if (variant.kind !== 'ref') {
          continue;
        }
        const target = resolve(rawSchemas[originalOf.get(variant.name) ?? '']);
        const objectLike =
          target.type === undefined ? target.items === undefined && !('enum' in target) : target.type === 'object';
        if (!objectLike) {
          continue;
        }
        const tags = explicit
          .filter(([, target]) => (refName(String(target)) ?? nameOf.get(String(target))) === variant.name)
          .map(([tag]) => tag);
        mapping[variant.name] = tags.length ? tags : [originalOf.get(variant.name) ?? variant.name];
      }
      return { nullable, node: { kind: 'union', variants, discriminator: { property, mapping } } };
    }
    return { nullable, node: variants.length === 1 ? variants[0] : { kind: 'union', variants } };
  };

  const exampleOf = <T>(raw: Raw, valid: (value: unknown) => value is T): { example?: T } => {
    const candidates = [raw.example, ...(Array.isArray(raw.examples) ? raw.examples.slice(0, 1) : []), raw.default];
    const found = candidates.find(valid);
    return found === undefined ? {} : { example: found };
  };

  const byType = (type: string, raw: Raw, stack: string[]): SchemaNode => {
    switch (type) {
      case 'string': {
        if (raw.format === 'binary' || raw.contentMediaType === 'application/octet-stream') {
          return { kind: 'binary' };
        }
        const example = exampleOf(raw, (value): value is string => typeof value === 'string');
        return typeof raw.format === 'string'
          ? { kind: 'string', format: raw.format, ...example }
          : { kind: 'string', ...example };
      }
      case 'integer':
      case 'number': {
        const integer = type === 'integer';
        const example = exampleOf(
          raw,
          (value): value is number =>
            typeof value === 'number' && Number.isFinite(value) && (!integer || Number.isInteger(value)),
        );
        return typeof raw.format === 'string'
          ? { kind: 'number', integer, format: raw.format, ...example }
          : { kind: 'number', integer, ...example };
      }
      case 'boolean':
        return { kind: 'boolean', ...exampleOf(raw, (value): value is boolean => typeof value === 'boolean') };
      case 'array': {
        return { kind: 'array', items: toSchema(itemSchema(raw), stack) };
      }
      case 'object':
        return objectOf(raw, stack).node;
      default:
        warn(`Unknown schema type "${type}" was typed as unknown.`);
        return { kind: 'unknown' };
    }
  };

  function toSchema(raw: any, stack: string[] = []): SchemaNode {
    if (raw === false) {
      return { kind: 'never' };
    }
    if (raw === null || typeof raw !== 'object') {
      return { kind: 'unknown' };
    }

    if (typeof raw.$ref === 'string') {
      const name = refName(raw.$ref);
      if (name) {
        return withMeta({ kind: 'ref', name }, raw, raw.nullable === true);
      }
      if (stack.includes(raw.$ref)) {
        warn(`Circular $ref outside components.schemas was typed as unknown: ${raw.$ref}`);
        return { kind: 'unknown' };
      }
      return toSchema(deref(raw.$ref), [...stack, raw.$ref]);
    }

    let nullable = raw.nullable === true;
    let types: string[] | undefined = Array.isArray(raw.type)
      ? [...raw.type]
      : typeof raw.type === 'string'
        ? [raw.type]
        : undefined;
    if (types?.includes('null')) {
      nullable = true;
      types = types.filter((type) => type !== 'null');
    }
    const done = (node: SchemaNode) => withMeta(node, raw, nullable);

    if ('const' in raw) {
      if (raw.const === null) {
        return done({ kind: 'null' });
      }
      if (typeof raw.const === 'object') {
        return done({ kind: 'unknown' });
      }
      return done({ kind: 'literal', value: raw.const });
    }

    if (Array.isArray(raw.enum)) {
      if (!raw.enum.length) {
        return withMeta({ kind: 'never' }, raw, false);
      }
      if (raw.enum.includes(null)) {
        nullable = true;
      }
      const values: Literal[] = [
        ...new Set<Literal>(raw.enum.filter((v: unknown) => v !== null && typeof v !== 'object')),
      ];
      return done(values.length ? { kind: 'enum', values } : { kind: 'null' });
    }

    const groups = [raw.oneOf, raw.anyOf].filter(Array.isArray);
    if (Array.isArray(raw.allOf) || groups.length) {
      const parts: SchemaNode[] = [];
      if (Array.isArray(raw.allOf)) {
        parts.push(...mergeAllOf(raw, stack));
      } else if (hasShape(raw)) {
        parts.push(objectOf(raw, stack).node);
      }
      for (const alternatives of groups) {
        const union = unionOf(raw, alternatives, stack);
        if (groups.length > 1 && union.nullable) {
          parts.push(union.node ? { ...union.node, nullable: true } : { kind: 'null' });
          continue;
        }
        if (union.nullable) {
          nullable = true;
        }
        if (union.node) {
          parts.push(union.node);
        }
      }
      if (!parts.length) {
        return done({ kind: nullable ? 'null' : 'unknown' });
      }
      return done(parts.length === 1 ? { ...parts[0]! } : { kind: 'intersection', parts });
    }

    if (!types?.length) {
      if (types) {
        return done({ kind: 'null' });
      }
      if (hasShape(raw) || raw.additionalProperties !== undefined) {
        types = ['object'];
      } else if (raw.items !== undefined) {
        types = ['array'];
      } else {
        return done({ kind: 'unknown' });
      }
    }

    const nodes = types.map((type) => byType(type, raw, stack));
    return done(nodes.length === 1 ? nodes[0]! : { kind: 'union', variants: nodes });
  }

  const pick = (content: unknown, preferences: RegExp[]): [string, Raw] | undefined => {
    const entries = Object.entries<Raw>(content && typeof content === 'object' ? (content as Raw) : {});
    for (const preference of preferences) {
      const found = entries.find(([type]) => preference.test(type));
      if (found) {
        return found;
      }
    }
    return entries[0];
  };

  const JSON_TYPE = /[/+]json/i;

  const bodyKind = (contentType: string): BodyKind => {
    if (JSON_TYPE.test(contentType)) {
      return 'json';
    }
    if (/^multipart\/form-data/i.test(contentType)) {
      return 'multipart';
    }
    if (/x-www-form-urlencoded/i.test(contentType)) {
      return 'form';
    }
    if (/^text\//i.test(contentType)) {
      return 'text';
    }
    return 'binary';
  };

  const toBody = (rawBody: unknown): Body | undefined => {
    const requestBody = resolve(rawBody);
    const picked = pick(requestBody.content, [
      JSON_TYPE,
      /^multipart\/form-data/i,
      /x-www-form-urlencoded/i,
      /^text\//i,
    ]);
    if (!picked) {
      return undefined;
    }
    const [contentType, media] = picked;
    const kind = bodyKind(contentType);
    const schema: SchemaNode =
      kind === 'binary' ? { kind: 'binary' } : kind === 'text' ? { kind: 'string' } : toSchema(media?.schema);
    const body: Body = { required: requestBody.required === true, contentType, kind, schema };
    const deep = Object.entries<Raw>(media?.encoding && typeof media.encoding === 'object' ? media.encoding : {})
      .filter(([, encoding]) => encoding?.style === 'deepObject')
      .map(([name]) => name)
      .sort();
    if (deep.length) {
      body.deep = deep;
    }
    return body;
  };

  const toResponse = (code: string, rawResponse: unknown): ApiResponse => {
    const response = resolve(rawResponse);
    const base: ApiResponse = {
      status: /^default$/i.test(code) ? 'default' : String(code).toUpperCase(),
      kind: 'empty',
    };
    if (typeof response.description === 'string' && response.description) {
      base.description = response.description;
    }
    const picked = pick(response.content, [JSON_TYPE, /^text\/event-stream/i, /^text\//i]);
    if (!picked) {
      return base;
    }
    const [contentType, media] = picked;
    const kind: ResponseKind = JSON_TYPE.test(contentType)
      ? 'json'
      : /^text\/event-stream/i.test(contentType)
        ? 'sse'
        : /^text\//i.test(contentType)
          ? 'text'
          : 'binary';
    const result: ApiResponse = { ...base, contentType, kind };
    if (kind === 'json') {
      result.schema = toSchema(media?.schema);
    }
    if (kind === 'sse') {
      result.schema = toSchema(media?.itemSchema ?? media?.schema ?? { type: 'string' });
    }
    return result;
  };

  const toParams = (rawParams: unknown[]): Param[] => {
    const params = new Map<string, Param>();
    for (const rawParam of rawParams) {
      const param = resolve(rawParam);
      if (typeof param.name !== 'string' || !LOCATIONS.includes(param.in)) {
        continue;
      }
      const schema: SchemaNode =
        param.schema !== undefined
          ? toSchema(param.schema)
          : toSchema(Object.values<Raw>(param.content ?? {})[0]?.schema);
      const entry: Param = {
        name: param.name,
        in: param.in,
        required: param.in === 'path' || param.required === true,
        schema,
      };
      if (typeof param.description === 'string' && param.description) {
        entry.description = param.description;
      }
      if (param.in === 'query') {
        const style = queryStyle(param, schema);
        if (style) {
          entry.style = style;
        }
      }
      params.set(`${param.in}:${param.name}`, entry);
    }
    return [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, param]) => param);
  };

  const found: Array<{ info: OperationInfo; item: Raw; raw: Raw }> = [];
  for (const [path, rawItem] of Object.entries<unknown>(root.paths ?? {})) {
    const item = resolve(rawItem);
    for (const method of METHODS) {
      const raw = item[method];
      if (!raw || typeof raw !== 'object') {
        continue;
      }
      const info: OperationInfo = { method, path, tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [] };
      if (typeof raw.operationId === 'string' && raw.operationId) {
        info.operationId = raw.operationId;
      }
      if (options.filter && !options.filter(info)) {
        continue;
      }
      found.push({ info, item, raw });
    }
  }
  found.sort((a, b) =>
    a.info.path !== b.info.path
      ? a.info.path < b.info.path
        ? -1
        : 1
      : METHODS.indexOf(a.info.method) - METHODS.indexOf(b.info.method),
  );

  const security: SecurityScheme[] = [];
  for (const [name, rawScheme] of Object.entries<unknown>(root.components?.securitySchemes ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const scheme = resolve(rawScheme);
    const http = String(scheme.scheme ?? '').toLowerCase();
    const described =
      typeof scheme.description === 'string' && scheme.description ? { description: scheme.description } : {};
    if (scheme.type === 'oauth2' || scheme.type === 'openIdConnect' || (scheme.type === 'http' && http === 'bearer')) {
      security.push({ name, kind: 'bearer', ...described });
    } else if (scheme.type === 'http' && http === 'basic') {
      security.push({ name, kind: 'basic', ...described });
    } else if (
      scheme.type === 'apiKey' &&
      typeof scheme.name === 'string' &&
      ['header', 'query', 'cookie'].includes(scheme.in)
    ) {
      security.push({ name, kind: 'apiKey', in: scheme.in, param: scheme.name, ...described });
    } else {
      warn(`Security scheme "${name}" is of a kind kiln cannot send, so it was left out.`);
    }
  }
  const sendable = new Set(security.map((scheme) => scheme.name));
  const toSecurity = (raw: unknown): string[][] =>
    (Array.isArray(raw) ? raw : [])
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => Object.keys(entry).sort())
      .filter((names) => names.every((name) => sendable.has(name)));

  const usedIds = new Set<string>(RUNTIME_EXPORTS);
  const operations: Operation[] = found.map(({ info, item, raw }) => {
    const fallback = info.operationId ?? `${info.method} ${info.path.replace(/\{([^}]+)\}/g, 'by $1')}`;
    const operation: Operation = {
      id: unique(camel(options.operationName?.(info) ?? fallback), usedIds),
      method: info.method,
      path: info.path,
      tags: info.tags,
      params: toParams([
        ...(Array.isArray(item.parameters) ? item.parameters : []),
        ...(Array.isArray(raw.parameters) ? raw.parameters : []),
      ]),
      responses: Object.entries<unknown>(raw.responses ?? {})
        .map(([code, response]) => toResponse(code, response))
        .sort((a, b) => (a.status < b.status ? -1 : a.status > b.status ? 1 : 0)),
    };
    if (typeof raw.summary === 'string' && raw.summary) {
      operation.summary = raw.summary;
    }
    if (typeof raw.description === 'string' && raw.description) {
      operation.description = raw.description;
    }
    if (raw.deprecated === true) {
      operation.deprecated = true;
    }
    const body = raw.requestBody ? toBody(raw.requestBody) : undefined;
    if (body) {
      operation.body = body;
    }
    const accepted = toSecurity(Array.isArray(raw.security) ? raw.security : root.security);
    if (accepted.length) {
      operation.security = accepted;
    }
    return operation;
  });
  operations.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const schemas = [...nameOf.entries()]
    .map(([key, name]) => ({ name, schema: toSchema(rawSchemas[key]) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return {
    title: String(root.info?.title ?? 'API'),
    version: String(root.info?.version ?? '0.0.0'),
    schemas,
    operations,
    ...(security.length ? { security } : {}),
    warnings,
  };
}
