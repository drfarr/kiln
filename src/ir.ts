/**
 * The intermediate model. Generators only ever see this, never raw OpenAPI,
 * so 3.0 and 3.1 differences, $refs and allOf merging are solved in one place.
 * Everything here is plain JSON so a model can be saved and diffed later.
 */

export type Literal = string | number | boolean | null;

export interface Meta {
  description?: string;
  deprecated?: boolean;
  nullable?: boolean;
}

export interface Property {
  name: string;
  required: boolean;
  /** Only ever sent by the server: left out of request types. */
  readOnly?: boolean;
  /** Only ever sent by the client: left out of response types. */
  writeOnly?: boolean;
  schema: SchemaNode;
}

export interface Discriminator {
  property: string;
  /** Schema name of a variant to the tag values that select it. */
  mapping: Record<string, string[]>;
}

export type SchemaNode = Meta &
  (
    | { kind: 'unknown' | 'never' | 'null' | 'binary' }
    // `example` is the spec's own example or default, kept only when it is a valid value of the type.
    | { kind: 'boolean'; example?: boolean }
    | { kind: 'string'; format?: string; example?: string }
    | { kind: 'number'; integer: boolean; format?: string; example?: number }
    | { kind: 'literal'; value: Literal }
    | { kind: 'enum'; values: Literal[] }
    | { kind: 'array'; items: SchemaNode }
    | { kind: 'object'; properties: Property[]; additional: SchemaNode | null }
    | { kind: 'union'; variants: SchemaNode[]; discriminator?: Discriminator }
    | { kind: 'intersection'; parts: SchemaNode[] }
    | { kind: 'ref'; name: string }
  );

export type ObjectNode = Extract<SchemaNode, { kind: 'object' }>;

/** deep: `a[b]=1`, `a[0]=1`. csv: `a=1,2`. pipe: `a=1|2`. space: `a=1 2`. */
export type ParamStyle = 'deep' | 'csv' | 'pipe' | 'space';

export type ParamLocation = 'path' | 'query' | 'header' | 'cookie';

export interface Param {
  name: string;
  in: ParamLocation;
  required: boolean;
  description?: string;
  /** How a non-default query parameter is written. Absent means `a=1&a=2`. */
  style?: ParamStyle;
  schema: SchemaNode;
}

export type BodyKind = 'json' | 'multipart' | 'form' | 'text' | 'binary';
export type ResponseKind = 'json' | 'text' | 'binary' | 'sse' | 'empty';

export interface Body {
  required: boolean;
  contentType: string;
  kind: BodyKind;
  /** Form fields that use bracket encoding. */
  deep?: string[];
  schema: SchemaNode;
}

export interface ApiResponse {
  /** "200", "4XX" or "default". */
  status: string;
  description?: string;
  contentType?: string;
  kind: ResponseKind;
  schema?: SchemaNode;
}

export interface Operation {
  /** Unique, valid identifier. This is the generated function name. */
  id: string;
  method: string;
  path: string;
  summary?: string;
  description?: string;
  deprecated?: boolean;
  tags: string[];
  params: Param[];
  body?: Body;
  responses: ApiResponse[];
}

export interface NamedSchema {
  name: string;
  schema: SchemaNode;
}

export interface ApiModel {
  title: string;
  version: string;
  schemas: NamedSchema[];
  operations: Operation[];
  warnings: string[];
}
