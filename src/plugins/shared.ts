import type { ApiModel, Operation, Param, ParamLocation } from '../ir.ts';
import { pascal, RUNTIME_EXPORTS, unique } from '../naming.ts';

/** Headers the fetch layer owns. Declaring them as parameters has no effect, so they are left out. */
const IGNORED_HEADERS = new Set(['accept', 'content-type', 'authorization']);

/** The parameters of one location that end up in the generated function's arguments. */
export function inputParams(op: Operation, location: ParamLocation): Param[] {
  return op.params.filter(
    (param) => param.in === location && !(location === 'header' && IGNORED_HEADERS.has(param.name.toLowerCase())),
  );
}

export interface OperationNames {
  /** Name of the exported `…Args` type. Only exported when `hasArgs`. */
  args: string;
  /** Name of the exported `…Result` type. */
  result: string;
  hasArgs: boolean;
  /** False when every argument is optional, so the function can be called with none. */
  required: boolean;
}

/** The names the client plugin gives each operation's types. Other plugins use this to refer to them. */
export function operationNames(model: ApiModel): Map<string, OperationNames> {
  const taken = new Set<string>(RUNTIME_EXPORTS);
  const names = new Map<string, OperationNames>();
  for (const op of model.operations) {
    const base = pascal(op.id);
    const inputs = (['path', 'query', 'header'] as const).flatMap((location) => inputParams(op, location));
    names.set(op.id, {
      args: unique(`${base}Args`, taken),
      result: unique(`${base}Result`, taken),
      hasArgs: inputs.length > 0 || Boolean(op.body),
      required: inputs.some((param) => param.required) || Boolean(op.body?.required),
    });
  }
  return names;
}
