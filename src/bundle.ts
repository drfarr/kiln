import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, resolve as resolvePath } from 'node:path';
import { parse as parseYaml } from 'yaml';

// Raw OpenAPI is untyped input.
type Raw = any;

const isUrl = (value: string) => /^https?:\/\//i.test(value);

/** Reads and parses one JSON or YAML document from an absolute path or an http(s) URL. */
export async function readDocument(location: string): Promise<unknown> {
  let text: string;
  if (isUrl(location)) {
    const response = await fetch(location);
    if (!response.ok) throw new Error(`Could not fetch ${location}: HTTP ${response.status}`);
    text = await response.text();
  } else {
    text = await readFile(location, 'utf8');
  }
  return text.trimStart().startsWith('{') ? JSON.parse(text) : parseYaml(text);
}

/** Keys whose value is a schema, or a container of schemas. */
const SCHEMA_KEYS = new Set([
  'schema', 'schemas', 'items', 'itemSchema', 'prefixItems', 'additionalProperties', 'not', 'allOf', 'oneOf', 'anyOf',
  'properties', 'patternProperties', '$defs', 'definitions',
]);
/** Keys whose value is a map from names to things, so the keys inside are names, not keywords. */
const NAME_MAPS = new Set([
  'properties', 'patternProperties', '$defs', 'definitions', 'schemas', 'parameters', 'responses', 'requestBodies',
  'headers', 'paths', 'callbacks', 'content', 'encoding', 'links', 'securitySchemes', 'pathItems', 'webhooks',
]);

function join(base: string, relative: string): string {
  if (isUrl(relative)) return relative;
  if (isUrl(base)) {
    const url = new URL(relative, base);
    // A spec fetched from the network must not be able to make kiln read local files.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Refusing non-http $ref from a remote spec: ${relative}`);
    return url.href;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(relative)) throw new Error(`Unsupported $ref scheme: ${relative}`);
  return resolvePath(dirname(base), relative);
}

function pointer(doc: Raw, fragment: string, label: string): Raw {
  let node = doc;
  for (const segment of fragment.split('/').filter(Boolean)) {
    node = node?.[decodeURIComponent(segment).replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  if (node === undefined) throw new Error(`Unresolved $ref: ${label}`);
  return node;
}

/**
 * Pulls every external `$ref` (other files, other URLs) into the root document and
 * rewrites the refs to point inside it. External schemas become named entries in
 * `components.schemas`, so they generate named types like any other schema.
 * Mutates and returns `root`.
 */
export async function bundle(
  root: Raw,
  location: string,
  read: (location: string) => Promise<unknown> = readDocument,
): Promise<Raw> {
  if (!root || typeof root !== 'object') return root;
  const documents = new Map<string, Raw>([[location, root]]);
  const slots = new Map<string, string>();
  // `definitions` is where Swagger 2.0 keeps its schemas.
  const usedNames = new Set<string>([...Object.keys(root.components?.schemas ?? {}), ...Object.keys(root.definitions ?? {})]);
  let counter = 0;

  const load = async (uri: string): Promise<Raw> => {
    if (!documents.has(uri)) documents.set(uri, await read(uri));
    return documents.get(uri);
  };

  const schemaName = (fragment: string, uri: string): string => {
    const segments = fragment.split('/').filter(Boolean);
    const wanted = segments.length
      ? decodeURIComponent(segments[segments.length - 1]!)
      : basename(uri.split(/[?#]/)[0]!, extname(uri.split(/[?#]/)[0]!));
    let name = wanted || 'External';
    for (let i = 2; usedNames.has(name); i++) name = `${wanted}${i}`;
    usedNames.add(name);
    return name;
  };

  const visit = async (node: Raw, base: string, inSchema: boolean, isNameMap: boolean): Promise<void> => {
    if (Array.isArray(node)) {
      for (const item of node) await visit(item, base, inSchema, false);
      return;
    }
    if (!node || typeof node !== 'object') return;

    if (typeof node.$ref === 'string' && !isNameMap) {
      node.$ref = await relocate(node.$ref, base, inSchema);
      return;
    }

    // A discriminator mapping points at schemas with plain strings, not $ref objects.
    if (!isNameMap && node.discriminator && typeof node.discriminator.mapping === 'object' && node.discriminator.mapping) {
      const mapping = node.discriminator.mapping;
      for (const [tag, target] of Object.entries(mapping)) {
        // A bare word is a schema name, which the parser resolves. Anything else is a reference.
        if (typeof target === 'string' && /[#/]|\.(json|ya?ml)$/i.test(target)) mapping[tag] = await relocate(target, base, true);
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (isNameMap) {
        await visit(value, base, inSchema, false);
      } else if (key !== 'example' && key !== 'examples') {
        await visit(value, base, inSchema || SCHEMA_KEYS.has(key), NAME_MAPS.has(key));
      }
    }
  };

  /** Brings the target of a reference into the root document if it lives elsewhere, and returns the reference to use. */
  const relocate = async (ref: string, base: string, inSchema: boolean): Promise<string> => {
    const hash = ref.indexOf('#');
    const file = hash === -1 ? ref : ref.slice(0, hash);
    const fragment = hash === -1 ? '' : ref.slice(hash + 1);
    if (!file && base === location) return ref; // already internal to the root
    const uri = file ? join(base, file) : base;
    if (uri === location) return `#${fragment}`;
    const key = `${uri}#${fragment}`;
    let slot = slots.get(key);
    if (!slot) {
      const target = structuredClone(pointer(await load(uri), fragment, ref));
      if (inSchema) {
        const name = schemaName(fragment, uri);
        root.components ??= {};
        root.components.schemas ??= {};
        root.components.schemas[name] = target;
        slot = `#/components/schemas/${encodeURIComponent(name.replace(/~/g, '~0').replace(/\//g, '~1'))}`;
      } else {
        root['x-kiln-external'] ??= {};
        const id = `e${counter++}`;
        root['x-kiln-external'][id] = target;
        slot = `#/x-kiln-external/${id}`;
      }
      // Registered before descending, so files that reference each other terminate.
      slots.set(key, slot);
      await visit(target, uri, inSchema, false);
    }
    return slot;
  };

  await visit(root, location, false, false);
  return root;
}
