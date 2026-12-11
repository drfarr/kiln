import type { SchemaNode } from './ir.ts';
import { propKey } from './naming.ts';

export interface PrintOptions {
  /** How to write a reference to a named schema. Defaults to the bare name. */
  ref?: (name: string) => string;
  /** 'write' leaves out readOnly properties (request types). The default, 'read', leaves out writeOnly ones. */
  mode?: 'read' | 'write';
}

export function jsdoc(lines: Array<string | undefined | false>, indent = ''): string {
  const text = lines
    .filter((line): line is string => Boolean(line))
    .flatMap((line) => line.split('\n'))
    .map((line) => line.replace(/\*\//g, '*\\/').trimEnd());
  if (!text.length) return '';
  if (text.length === 1) return `${indent}/** ${text[0]} */\n`;
  return `${indent}/**\n${text.map((line) => `${indent} *${line ? ` ${line}` : ''}`).join('\n')}\n${indent} */\n`;
}

const literal = (value: unknown): string => JSON.stringify(value);

/** Prints a schema as a TypeScript type. `indent` is the indentation of the line it starts on. */
export function printType(node: SchemaNode, indent = '', options: PrintOptions = {}): string {
  const type = core(node, indent, options);
  if (!node.nullable || type === 'null' || type === 'unknown') return type;
  return type === 'never' ? 'null' : `${type} | null`;
}

function core(node: SchemaNode, indent: string, options: PrintOptions): string {
  switch (node.kind) {
    case 'unknown':
    case 'never':
    case 'null':
    case 'boolean':
    case 'string':
      return node.kind;
    case 'number':
      return 'number';
    case 'binary':
      return 'Blob';
    case 'literal':
      return literal(node.value);
    case 'enum':
      return node.values.map(literal).join(' | ');
    case 'ref':
      return options.ref ? options.ref(node.name) : node.name;
    case 'array':
      return `Array<${printType(node.items, indent, options)}>`;
    case 'object': {
      const visible = node.properties.filter((prop) => (options.mode === 'write' ? !prop.readOnly : !prop.writeOnly));
      if (!visible.length) {
        return node.additional ? `Record<string, ${printType(node.additional, indent, options)}>` : 'Record<string, never>';
      }
      const inner = `${indent}  `;
      const lines = visible.map((prop) => {
        const doc = jsdoc([prop.schema.description, prop.schema.deprecated && '@deprecated'], inner);
        return `${doc}${inner}${propKey(prop.name)}${prop.required ? '' : '?'}: ${printType(prop.schema, inner, options)};`;
      });
      if (node.additional) lines.push(`${inner}[key: string]: unknown;`);
      return `{\n${lines.join('\n')}\n${indent}}`;
    }
    case 'union': {
      const parts = node.variants.map((variant) => {
        const type = printType(variant, indent, options);
        const tags = variant.kind === 'ref' && !variant.nullable ? node.discriminator?.mapping[variant.name] : undefined;
        if (!tags?.length) return type;
        return `(${type} & { ${propKey(node.discriminator!.property)}: ${tags.map(literal).join(' | ')} })`;
      });
      return [...new Set(parts)].join(' | ');
    }
    case 'intersection':
      return node.parts
        .map((part) => {
          const type = printType(part, indent, options);
          const needsParens = part.nullable || part.kind === 'union' || (part.kind === 'enum' && part.values.length > 1);
          return needsParens ? `(${type})` : type;
        })
        .join(' & ');
  }
}
