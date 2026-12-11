import type { Plugin } from '../plugin.ts';
import { jsdoc, printType } from '../print.ts';
import { writableNames } from '../variants.ts';

/** Emits `types.ts`: one exported type per schema, in one file. */
export function types(): Plugin {
  return {
    name: 'types',
    generate({ model }) {
      const writable = writableNames(model);
      const blocks = model.schemas.flatMap(({ name, schema }) => {
        const doc = jsdoc([schema.description, schema.deprecated && '@deprecated']);
        const out = [`${doc}export type ${name} = ${printType(schema)};`];
        const requestName = writable.get(name);
        if (requestName) {
          const type = printType(schema, '', { mode: 'write', ref: (ref) => writable.get(ref) ?? ref });
          out.push(`/** ${name} as sent in a request: read-only properties are left out. */\nexport type ${requestName} = ${type};`);
        }
        return out;
      });
      return [{ path: 'types.ts', content: blocks.length ? `${blocks.join('\n\n')}\n` : 'export {};\n' }];
    },
  };
}
