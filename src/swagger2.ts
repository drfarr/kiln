// Raw Swagger is untyped input.
type Raw = any;

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch'];
const REF_PREFIXES: Array<[from: string, to: string]> = [
  ['#/definitions/', '#/components/schemas/'],
  ['#/parameters/', '#/components/parameters/'],
  ['#/responses/', '#/components/responses/'],
];
/** Keys of a Swagger 2 parameter or header that describe its value, and so belong in `schema` in OpenAPI 3. */
const VALUE_KEYS = [
  'type', 'format', 'items', 'enum', 'default', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems', 'uniqueItems', 'multipleOf', 'x-nullable',
];
const FORM_TYPES = ['multipart/form-data', 'application/x-www-form-urlencoded'];

const isObject = (value: unknown): value is Record<string, Raw> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Rewrites one schema (and everything inside it) from Swagger 2 to OpenAPI 3.0 conventions. Returns a copy. */
function schemaOf(node: Raw): Raw {
  if (Array.isArray(node)) return node.map(schemaOf);
  if (!isObject(node)) return node;
  if (typeof node.$ref === 'string') {
    for (const [from, to] of REF_PREFIXES) {
      if (node.$ref.startsWith(from)) return { ...node, $ref: to + node.$ref.slice(from.length) };
    }
    return { ...node };
  }
  const out: Raw = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'x-nullable') {
      if (value === true) out.nullable = true;
    } else if (key === 'discriminator' && typeof value === 'string') {
      out.discriminator = { propertyName: value };
    } else if (key === 'type' && value === 'file') {
      out.type = 'string';
      out.format = 'binary';
    } else if (key === 'example' || key === 'examples' || key === 'enum' || key === 'default' || key === 'required') {
      out[key] = value;
    } else if (key === 'properties' || key === 'definitions') {
      // A map from names to schemas: the keys are names, not keywords.
      out[key] = isObject(value) ? Object.fromEntries(Object.entries(value).map(([name, child]) => [name, schemaOf(child)])) : value;
    } else {
      out[key] = schemaOf(value);
    }
  }
  return out;
}

function valueSchema(source: Raw): Raw {
  const schema: Raw = {};
  for (const key of VALUE_KEYS) if (source[key] !== undefined) schema[key] = source[key];
  return schemaOf(schema);
}

/**
 * Converts a Swagger 2.0 document to OpenAPI 3.0, covering what code generation needs:
 * schemas, parameters (with collection formats), body and form parameters, and responses.
 * Security definitions are dropped, since kiln does not generate from them.
 */
export function convertSwagger2(doc: Raw): Raw {
  const resolve = (node: Raw, seen = new Set<string>()): Raw => {
    if (!isObject(node) || typeof node.$ref !== 'string') return node;
    if (!node.$ref.startsWith('#/') || seen.has(node.$ref)) throw new Error(`Unresolved $ref: ${node.$ref}`);
    seen.add(node.$ref);
    let target: Raw = doc;
    for (const segment of node.$ref.slice(2).split('/')) {
      target = target?.[decodeURIComponent(segment).replace(/~1/g, '/').replace(/~0/g, '~')];
    }
    if (target === undefined) throw new Error(`Unresolved $ref: ${node.$ref}`);
    return resolve(target, seen);
  };

  const parameter = (param: Raw): Raw => {
    const out: Raw = { name: param.name, in: param.in };
    if (param.description !== undefined) out.description = param.description;
    if (param.required !== undefined) out.required = param.required;
    if (param.deprecated !== undefined) out.deprecated = param.deprecated;
    out.schema = valueSchema(param);
    if (param.type === 'array' && param.in !== 'path' && param.in !== 'header') {
      const format = param.collectionFormat ?? 'csv';
      if (format === 'multi') out.explode = true;
      else {
        out.explode = false;
        if (format === 'pipes') out.style = 'pipeDelimited';
        else if (format === 'ssv') out.style = 'spaceDelimited';
        else out.style = 'form';
      }
    }
    return out;
  };

  const requestBody = (params: Raw[], consumes: string[]): Raw | undefined => {
    const body = params.find((param) => param.in === 'body');
    if (body) {
      const types = consumes.filter((type) => !FORM_TYPES.includes(type));
      const out: Raw = { content: Object.fromEntries((types.length ? types : ['application/json']).map((type) => [type, { schema: schemaOf(body.schema ?? {}) }])) };
      if (body.description !== undefined) out.description = body.description;
      if (body.required) out.required = true;
      return out;
    }
    const fields = params.filter((param) => param.in === 'formData');
    if (!fields.length) return undefined;
    const schema: Raw = { type: 'object', properties: {} };
    for (const field of fields) {
      schema.properties[field.name] = { ...valueSchema(field), ...(field.description !== undefined && { description: field.description }) };
    }
    const required = fields.filter((field) => field.required).map((field) => field.name);
    if (required.length) schema.required = required;
    const hasFile = fields.some((field) => field.type === 'file');
    const declared = consumes.filter((type) => FORM_TYPES.includes(type));
    // A file can only travel as multipart, whatever the spec says it consumes.
    const types = hasFile ? ['multipart/form-data'] : declared.length ? declared : ['application/x-www-form-urlencoded'];
    return { required: required.length > 0, content: Object.fromEntries(types.map((type) => [type, { schema }])) };
  };

  const response = (raw: Raw, produces: string[]): Raw => {
    const source = resolve(raw);
    const out: Raw = { description: source.description ?? '' };
    if (source.schema) {
      const schema = schemaOf(source.schema);
      const binary = source.schema.type === 'file';
      const types = produces.length ? produces : [binary ? 'application/octet-stream' : 'application/json'];
      out.content = Object.fromEntries(types.map((type) => [type, { schema }]));
    }
    if (isObject(source.headers)) {
      out.headers = Object.fromEntries(
        Object.entries<Raw>(source.headers).map(([name, header]) => [
          name,
          { ...(header.description !== undefined && { description: header.description }), schema: valueSchema(header) },
        ]),
      );
    }
    return out;
  };

  const paths: Raw = {};
  for (const [path, rawItem] of Object.entries<Raw>(doc.paths ?? {})) {
    const item = resolve(rawItem);
    if (!isObject(item)) continue;
    const shared: Raw[] = (item.parameters ?? []).map((param: Raw) => resolve(param));
    const outItem: Raw = {};
    const sharedPlain = shared.filter((param) => param.in !== 'body' && param.in !== 'formData');
    if (sharedPlain.length) outItem.parameters = sharedPlain.map(parameter);

    for (const [key, value] of Object.entries<Raw>(item)) {
      if (key.startsWith('x-')) outItem[key] = value;
      if (!METHODS.includes(key) || !isObject(value)) continue;
      const own: Raw[] = (value.parameters ?? []).map((param: Raw) => resolve(param));
      // An operation's parameter replaces a path-level one with the same name and place.
      const all = [...shared.filter((param) => !own.some((other) => other.name === param.name && other.in === param.in)), ...own];
      const consumes: string[] = value.consumes ?? doc.consumes ?? [];
      const produces: string[] = value.produces ?? doc.produces ?? [];

      const operation: Raw = {};
      for (const [field, fieldValue] of Object.entries(value)) {
        if (!['parameters', 'responses', 'consumes', 'produces', 'schemes', 'security'].includes(field)) operation[field] = fieldValue;
      }
      const plain = own.filter((param) => param.in !== 'body' && param.in !== 'formData');
      if (plain.length) operation.parameters = plain.map(parameter);
      const body = requestBody(all, consumes);
      if (body) operation.requestBody = body;
      operation.responses = Object.fromEntries(
        Object.entries<Raw>(value.responses ?? {}).map(([status, raw]) => [status, status.startsWith('x-') ? raw : response(raw, produces)]),
      );
      outItem[key] = operation;
    }
    paths[path] = outItem;
  }

  const out: Raw = { openapi: '3.0.3', info: doc.info ?? { title: 'API', version: '0' } };
  if (doc.host) {
    const scheme = doc.schemes?.includes('https') || !doc.schemes?.length ? 'https' : doc.schemes[0];
    out.servers = [{ url: `${scheme}://${doc.host}${doc.basePath ?? ''}` }];
  } else if (doc.basePath) {
    out.servers = [{ url: doc.basePath }];
  }
  if (doc.tags) out.tags = doc.tags;
  out.paths = paths;
  // `components.schemas` may already hold schemas that were pulled in from other files.
  const named = { ...(doc.definitions ?? {}), ...(doc.components?.schemas ?? {}) };
  out.components = { schemas: Object.fromEntries(Object.entries(named).map(([name, schema]) => [name, schemaOf(schema)])) };
  return out;
}
