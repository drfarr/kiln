/**
 * A mock `fetch` that answers every operation with example data built from the spec.
 * No service worker and no dependencies, so it works the same in tests, Node and the browser.
 */
import type { DriftNode, Manifest } from './drift-runtime.ts';

export interface MockRoute {
  id: string;
  method: string;
  path: string;
  status: number;
  kind: string;
}

export interface MockRequest {
  /** The operation that matched. */
  id: string;
  method: string;
  url: URL;
  /** Path parameters, for example `{ petId: '1' }`. */
  params: Record<string, string>;
  /** The request body: parsed JSON, form fields as an object, or the raw value. */
  body: unknown;
}

export interface MockReply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface MockOptions {
  /**
   * The base URL the client is configured with. When set, a request matches only
   * under this base path, so a path the spec does not have answers 404.
   */
  baseUrl?: string;
}

export type MockHandler = (request: MockRequest) => MockReply | void | Promise<MockReply | void>;

const CUT = Symbol('cut');
const FORMATS: Record<string, string> = {
  'date-time': '2024-01-01T00:00:00Z',
  date: '2024-01-01',
  time: '12:00:00Z',
  duration: 'P1D',
  email: 'user@example.com',
  uuid: '00000000-0000-4000-8000-000000000000',
  uri: 'https://example.com',
  url: 'https://example.com',
  hostname: 'example.com',
  ipv4: '192.0.2.1',
  ipv6: '2001:db8::1',
  byte: 'c3RyaW5n',
};

/** What a string property is likely to hold, judged by the last word of its name. First match wins. */
const NAMES: Array<[words: string, value: string]> = [
  ['email', 'user@example.com'],
  ['(?:avatar|image|photo|picture|logo|icon|thumbnail)(?:_url|_uri|_link)?', 'https://example.com/image.png'],
  ['url|uri|href|link|website|homepage', 'https://example.com'],
  ['at|timestamp|datetime', '2024-01-01T00:00:00Z'],
  ['date|on|birthday|dob', '2024-01-01'],
  ['id', '1'],
  ['first_name|given_name|firstname', 'Jane'],
  ['last_name|family_name|surname|lastname', 'Doe'],
  ['full_name|display_name|fullname', 'Jane Doe'],
  ['username|login|handle', 'janedoe'],
  ['phone|mobile|tel|telephone', '+1 555 0100'],
  ['street|address|address_line1|line1', '1 Example Street'],
  ['city|town', 'London'],
  ['postcode|postal_code|zip|zip_code', 'SW1A 1AA'],
  ['country_code', 'GB'],
  ['country', 'United Kingdom'],
  ['currency|currency_code', 'USD'],
  ['locale|language|lang', 'en'],
  ['timezone|time_zone|tz', 'Europe/London'],
  ['color|colour', '#336699'],
  ['ip|ip_address', '192.0.2.1'],
  ['domain|host|hostname', 'example.com'],
  ['slug', 'example-slug'],
  ['version', '1.0.0'],
  ['filename|file_name', 'example.txt'],
  ['content_type|mime_type|media_type', 'application/json'],
];
const NAME_RULES = NAMES.map(([words, value]) => [new RegExp(`(^|_)(${words})s?$`), value] as const);
const named = new Map<string, string>();

/** A value for a string with no example and no known format: a guess from the property name, or the name itself. */
function byName(hint: string): string {
  const cached = named.get(hint);
  if (cached !== undefined) return cached;
  const key = hint.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const value = NAME_RULES.find(([rule]) => rule.test(key))?.[1] ?? hint;
  named.set(hint, value);
  return value;
}
/** Past this many values, optional properties and array items are left out, to keep huge schemas usable. */
const BUDGET = 5000;

/** Builds a deterministic example value for a schema. The result always satisfies the drift checker. */
export function example(node: DriftNode, schemas: Record<string, DriftNode>): unknown {
  let spent = 0;
  const build = (current: DriftNode, stack: string[], hint: string): unknown => {
    spent++;
    const value = bare(current, stack, hint);
    return value === CUT && current.n ? null : value;
  };
  const bare = (current: DriftNode, stack: string[], hint: string): unknown => {
    switch (current.t) {
      case 'ref': {
        const target = schemas[current.name];
        if (!target) return {};
        // A schema that contains itself cannot be expanded forever: the caller leaves this value out.
        if (stack.includes(current.name)) return CUT;
        return build(target, [...stack, current.name], hint);
      }
      case 'any':
        return {};
      case 'null':
        return null;
      case 'boolean':
        return current.e ?? true;
      case 'number':
        return current.e ?? 1;
      case 'string':
        return current.e ?? FORMATS[current.f ?? ''] ?? byName(hint);
      case 'enum':
        return current.v[0] ?? null;
      case 'array': {
        if (spent > BUDGET) return [];
        const item = build(current.items, stack, hint);
        return item === CUT ? [] : [item];
      }
      case 'object': {
        const out: Record<string, unknown> = {};
        for (const [key, prop] of Object.entries(current.props)) {
          const required = current.req.includes(key);
          if (!required && spent > BUDGET) continue;
          const value = build(prop, stack, key);
          if (value !== CUT) out[key] = value;
          // A required property cannot be left out, so the whole object is cut instead:
          // the nearest optional property or array above it then goes without.
          else if (required) return CUT;
        }
        return out;
      }
      case 'union': {
        for (const variant of current.of) {
          const value = build(variant, stack, hint);
          if (value !== CUT) return value;
        }
        return CUT;
      }
      case 'all': {
        const parts = current.of.map((part) => build(part, stack, hint));
        if (parts.includes(CUT)) return CUT;
        const isRecord = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value);
        return parts.every(isRecord) ? Object.assign({}, ...parts) : parts[0];
      }
    }
  };
  const value = build(node, [], 'string');
  return value === CUT ? null : value;
}

function readBody(body: unknown): unknown {
  if (typeof body === 'string') {
    try {
      return JSON.parse(body);
    } catch {
      return body;
    }
  }
  if (body instanceof URLSearchParams || body instanceof FormData) return Object.fromEntries(body.entries());
  return body;
}

function respond(kind: string, status: number, body: unknown, headers: Record<string, string> = {}): Response {
  if (kind === 'empty' || status === 204 || status === 205 || status === 304) return new Response(null, { status, headers });
  if (kind === 'json') {
    return new Response(JSON.stringify(body ?? null), { status, headers: { 'content-type': 'application/json', ...headers } });
  }
  if (kind === 'sse' || kind === 'sse-text') {
    const data = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    return new Response(`data: ${data}\n\n`, { status, headers: { 'content-type': 'text/event-stream', ...headers } });
  }
  if (kind === 'binary') {
    return new Response(body instanceof Blob ? body : new Blob([]), { status, headers: { 'content-type': 'application/octet-stream', ...headers } });
  }
  return new Response(typeof body === 'string' ? body : 'string', { status, headers: { 'content-type': 'text/plain', ...headers } });
}

/**
 * Returns a `fetch` replacement. Each operation answers with its first success response,
 * filled with example data, unless a handler in `overrides` returns something else.
 */
export function createMockFetch(
  manifest: Manifest,
  routes: MockRoute[],
  overrides: Record<string, MockHandler | undefined> = {},
  options: MockOptions = {},
): typeof fetch {
  const escape = (text: string) => text.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  const base = options.baseUrl === undefined ? undefined : escape(new URL(options.baseUrl, 'http://mock.local').pathname.replace(/\/$/, ''));
  const table = routes
    .map((route) => {
      const names: string[] = [];
      const pattern = route.path
        .split(/(\{[^}]+\})/)
        .map((part) => {
          if (!part.startsWith('{')) return escape(part);
          names.push(part.slice(1, -1));
          return '([^/]+)';
        })
        .join('');
      // An operation at "/" is requested as the base URL itself.
      const isRoot = route.path === '/';
      if (base !== undefined) return { route, names, isRoot, regex: new RegExp(`^${base}${isRoot ? '' : pattern}/?$`) };
      // Without a base URL the mock does not know where the base path ends,
      // so an operation at "/" matches any path and is tried last.
      return { route, names, isRoot, regex: isRoot ? /^/ : new RegExp(`${pattern}/?$`) };
    })
    // Literal paths win over parameterised ones: /pets/mine before /pets/{id}.
    .sort((a, b) => Number(a.isRoot) - Number(b.isRoot) || a.names.length - b.names.length || b.route.path.length - a.route.path.length);

  const mock = async (input: unknown, init?: { method?: string; body?: unknown }): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : String((input as { url?: string }).url);
    const url = new URL(raw, 'http://mock.local');
    const method = (init?.method ?? (input as { method?: string }).method ?? 'GET').toUpperCase();
    for (const { route, names, regex } of table) {
      if (route.method !== method) continue;
      const match = regex.exec(url.pathname);
      if (!match) continue;
      const params = Object.fromEntries(names.map((name, i) => [name, decodeURIComponent(match[i + 1]!)]));
      const reply = await overrides[route.id]?.({ id: route.id, method, url, params, body: readBody(init?.body) });
      if (reply) {
        const status = reply.status ?? route.status;
        const kind = reply.body === undefined ? 'empty' : typeof reply.body === 'string' && route.kind !== 'json' ? route.kind : 'json';
        return respond(status === route.status && reply.body === undefined ? route.kind : kind, status, reply.body, reply.headers);
      }
      const node = manifest.operations[route.id]?.[String(route.status)];
      return respond(route.kind, route.status, node ? example(node, manifest.schemas) : undefined);
    }
    return respond('json', 404, { message: `No mock for ${method} ${url.pathname}` });
  };
  return mock as typeof fetch;
}
