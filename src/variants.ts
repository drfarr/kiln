import type { ApiModel, SchemaNode } from './ir.ts';
import { unique } from './naming.ts';

/** Calls `visit` for a schema and everything nested inside it. Does not follow references. */
export function walkSchema(node: SchemaNode, visit: (node: SchemaNode) => void): void {
  visit(node);
  switch (node.kind) {
    case 'array':
      walkSchema(node.items, visit);
      break;
    case 'object':
      for (const prop of node.properties) walkSchema(prop.schema, visit);
      if (node.additional) walkSchema(node.additional, visit);
      break;
    case 'union':
      for (const variant of node.variants) walkSchema(variant, visit);
      break;
    case 'intersection':
      for (const part of node.parts) walkSchema(part, visit);
      break;
    default:
      break;
  }
}

/**
 * Schemas whose request form differs from their response form, because they
 * (or something they reference) have readOnly or writeOnly properties.
 * Maps each schema name to the name of its request form, for example Pet to PetWritable.
 */
export function writableNames(model: ApiModel): Map<string, string> {
  const info = model.schemas.map(({ name, schema }) => {
    const refs = new Set<string>();
    let own = false;
    walkSchema(schema, (node) => {
      if (node.kind === 'ref') refs.add(node.name);
      if (node.kind === 'object' && node.properties.some((prop) => prop.readOnly || prop.writeOnly)) own = true;
    });
    return { name, refs, own };
  });

  const marked = new Set(info.filter((entry) => entry.own).map((entry) => entry.name));
  for (let changed = marked.size > 0; changed; ) {
    changed = false;
    for (const entry of info) {
      if (marked.has(entry.name) || ![...entry.refs].some((ref) => marked.has(ref))) continue;
      marked.add(entry.name);
      changed = true;
    }
  }

  const used = new Set(model.schemas.map((entry) => entry.name));
  const names = new Map<string, string>();
  for (const name of [...marked].sort()) names.set(name, unique(`${name}Writable`, used));
  return names;
}
