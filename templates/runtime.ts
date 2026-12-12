/** The whole client runtime. No dependencies: it only needs a global `fetch`. */

export type Ok<S extends number, D> = { ok: true; status: S; data: D; response: Response };
export type Err<S extends number, E> = { ok: false; status: S; error: E; response: Response };
export type Result = Ok<number, unknown> | Err<number, unknown>;

/** deep: `a[b]=1`, `a[0]=1`. csv: `a=1,2`. pipe: `a=1|2`. space: `a=1 2`. */
export type ParamStyle = 'deep' | 'csv' | 'pipe' | 'space';
export type BodyKind = 'json' | 'multipart' | 'form' | 'text' | 'binary';
export type ResponseKind = 'json' | 'text' | 'binary' | 'sse' | 'sse-text' | 'empty';

export interface OperationSpec {
  id: string;
  method: string;
  path: string;
  body?: BodyKind;
  /** Query parameters and form fields that are not written the default way (`key=a&key=b`). */
  styles?: Record<string, ParamStyle>;
  responses: Record<string, ResponseKind>;
}

export interface RequestArgs {
  path?: Record<string, unknown>;
  query?: Record<string, unknown>;
  headers?: Record<string, unknown>;
  body?: unknown;
}

export interface ResultEvent {
  op: OperationSpec;
  status: number;
  kind: ResponseKind;
  body: unknown;
}

export interface ClientConfig {
  baseUrl: string;
  fetch?: typeof fetch;
  /** Static headers, or a function called before every request (for auth tokens). */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  /** Called after every response is read. Drift detection plugs in here. */
  onResult?: (event: ResultEvent) => void;
}

export interface RequestOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  baseUrl?: string;
  fetch?: typeof fetch;
}

const config: ClientConfig = { baseUrl: '' };

export function configure(next: Partial<ClientConfig>): void {
  Object.assign(config, next);
}

export class ApiError<S extends number = number, E = unknown> extends Error {
  readonly status: S;
  readonly error: E;
  readonly response: Response;

  constructor(result: Err<S, E>) {
    super(`Request failed with status ${result.status}`);
    this.name = 'ApiError';
    this.status = result.status;
    this.error = result.error;
    this.response = result.response;
  }
}

/** Turns a result into its success data, throwing `ApiError` for any error response. */
export async function unwrap<R extends Result>(promise: Promise<R>): Promise<Extract<R, { ok: true }>['data']> {
  const result: Result = await promise;
  if (result.ok) return result.data as never;
  // The cast keeps this compiling in projects with strict mode off, where the check above does not narrow.
  throw new ApiError(result as Err<number, unknown>);
}

const SEPARATORS: Record<string, string> = { csv: ',', pipe: '|', space: ' ' };

const text = (value: unknown): string =>
  Array.isArray(value)
    ? value.map(text).join(',')
    : value !== null && typeof value === 'object'
      ? JSON.stringify(value)
      : String(value);

/**
 * Flattens query parameters or form fields. Nested objects always use brackets (`a[b]=1`).
 * Arrays repeat the key (`a=1&a=2`) unless the spec asks for another style.
 */
function pairs(input: unknown, styles: Record<string, ParamStyle> = {}): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const walk = (key: string, value: unknown, indexed: boolean): void => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(indexed ? `${key}[${i}]` : key, item, indexed));
    } else if (value instanceof Date) {
      out.push([key, value.toISOString()]);
    } else if (typeof value === 'object') {
      for (const [name, item] of Object.entries(value)) walk(`${key}[${name}]`, item, true);
    } else {
      out.push([key, String(value)]);
    }
  };
  for (const [key, value] of Object.entries((input ?? {}) as Record<string, unknown>)) {
    const separator = SEPARATORS[styles[key] ?? ''];
    if (separator && Array.isArray(value)) out.push([key, value.map(String).join(separator)]);
    else walk(key, value, styles[key] === 'deep');
  }
  return out;
}

function formData(input: unknown): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries((input ?? {}) as Record<string, unknown>)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item === undefined || item === null) continue;
      if (item instanceof Blob) form.append(key, item);
      else form.append(key, text(item));
    }
  }
  return form;
}

function sniff(response: Response): ResponseKind {
  const type = response.headers.get('content-type') ?? '';
  if (!type) return 'empty';
  if (/[/+]json/i.test(type)) return 'json';
  if (/^text\/event-stream/i.test(type)) return 'sse';
  if (/^text\//i.test(type)) return 'text';
  return 'binary';
}

async function* events(response: Response, json: boolean): AsyncGenerator<unknown> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const boundary = /\r?\n\r?\n/.exec(buffer);
        if (!boundary) break;
        const block = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n');
        if (!data) continue;
        if (!json) {
          yield data;
          continue;
        }
        let parsed: unknown = data;
        try {
          parsed = JSON.parse(data);
        } catch {
          // Not JSON after all: hand over the raw text.
        }
        yield parsed;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function read(response: Response, kind: ResponseKind): Promise<unknown> {
  if (kind === 'sse' || kind === 'sse-text') return events(response, kind === 'sse');
  if (kind === 'empty' || response.status === 204 || response.status === 205) return undefined;
  if (kind === 'binary') return response.blob();
  const raw = await response.text();
  if (kind === 'text') return raw;
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export async function request(op: OperationSpec, args: RequestArgs = {}, init: RequestOptions = {}): Promise<any> {
  const path = op.path.replace(/\{([^}]+)\}/g, (_, name: string) => encodeURIComponent(text(args.path?.[name])));
  const search = new URLSearchParams(pairs(args.query, op.styles)).toString();
  const base = (init.baseUrl ?? config.baseUrl).replace(/\/$/, '');
  // An operation at "/" is the base URL itself. Adding the slash would ask for
  // ".../v1/", which many servers redirect to ".../v1" at the cost of a round trip.
  const url = base + (path === '/' && base ? '' : path) + (search ? `?${search}` : '');

  const headers = new Headers(typeof config.headers === 'function' ? await config.headers() : config.headers);
  for (const [key, value] of Object.entries(args.headers ?? {})) {
    if (value !== undefined && value !== null) headers.set(key, text(value));
  }
  for (const [key, value] of Object.entries(init.headers ?? {})) headers.set(key, value);

  let body: RequestInit['body'];
  if (args.body !== undefined) {
    if (op.body === 'json') {
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
      body = JSON.stringify(args.body);
    } else if (op.body === 'multipart') {
      body = formData(args.body);
    } else if (op.body === 'form') {
      body = new URLSearchParams(pairs(args.body, op.styles));
    } else {
      body = args.body as RequestInit['body'];
    }
  }

  const send = init.fetch ?? config.fetch ?? fetch;
  const response = await send(url, { method: op.method, headers, body, signal: init.signal });

  const status = String(response.status);
  const kind = op.responses[status] ?? op.responses[`${status[0]}XX`] ?? op.responses.default ?? sniff(response);
  const payload = await read(response, kind);
  config.onResult?.({ op, status: response.status, kind, body: payload });

  return response.ok
    ? { ok: true, status: response.status, data: payload, response }
    : { ok: false, status: response.status, error: payload, response };
}
