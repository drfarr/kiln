import { readdir, readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface CallSite {
  file: string;
  line: number;
  text: string;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.turbo', '.cache']);
const EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.astro']);
/** The files TypeScript itself can read. The rest (.vue, .svelte, .astro) are always searched as text. */
const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const MAX_BYTES = 1_000_000;
/** What the query plugin derives from an operation called `x`: `xQuery`, `xMutation` and so on. */
const DERIVED = ['', 'Query', 'InfiniteQuery', 'Mutation', 'QueryKey'];

async function listFiles(root: string, ignore: string[]): Promise<string[]> {
  const ignored = new Set(ignore.map((path) => resolve(path)));
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (ignored.has(resolve(full))) continue;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(full);
      } else if (entry.isFile() && EXTENSIONS.has(extname(entry.name)) && (await stat(full)).size <= MAX_BYTES) {
        files.push(full);
      }
    }
  };
  await walk(resolve(root));
  return files;
}

async function searchText(files: string[], symbols: string[]): Promise<Map<string, CallSite[]>> {
  const found = new Map<string, CallSite[]>();
  if (!symbols.length || !files.length) return found;
  const escaped = symbols.map((symbol) => symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(?<![\\w$])(${escaped.join('|')})(${DERIVED.slice(1).join('|')})?(?![\\w$])`, 'g');
  for (const file of files) {
    const lines = (await readFile(file, 'utf8')).split('\n');
    lines.forEach((text, index) => {
      for (const match of text.matchAll(pattern)) add(found, match[1]!, { file, line: index + 1, text: text.trim() });
    });
  }
  return found;
}

function add(found: Map<string, CallSite[]>, symbol: string, site: CallSite): void {
  const list = found.get(symbol) ?? [];
  if (!list.some((other) => other.file === site.file && other.line === site.line)) list.push(site);
  found.set(symbol, list);
}

/**
 * Finds where the given identifiers are used under `root`. This is a word-boundary
 * text search, not a type-aware one: it can match a comment or an unrelated
 * symbol with the same name, and it cannot see through imports under a new name.
 * `findUsages` is exact where TypeScript is installed.
 */
export async function findCallSites(
  root: string,
  symbols: string[],
  ignore: string[] = [],
): Promise<Map<string, CallSite[]>> {
  return searchText(await listFiles(root, ignore), symbols);
}

async function loadTypeScript(root: string): Promise<typeof import('typescript') | undefined> {
  // The project's own TypeScript first, so its tsconfig is read by the version it was written for.
  for (const from of [join(resolve(root), 'kiln.js'), import.meta.url]) {
    try {
      const loaded = await import(pathToFileURL(createRequire(from).resolve('typescript')).href);
      return loaded.default ?? loaded;
    } catch {
      // Not installed there: try the next place.
    }
  }
  return undefined;
}

export interface Usages {
  sites: Map<string, CallSite[]>;
  /** True when TypeScript resolved the symbols. False when it is not installed and a text search was used. */
  exact: boolean;
}

/**
 * Finds where the generated functions named in `operations` are used under `root`.
 * With TypeScript installed this follows the symbols themselves: renamed imports,
 * `import * as api` and re-exports are found, and comments or unrelated symbols
 * with the same name are not. Uses of what the query plugin derives from an
 * operation (`xQuery`, `xMutation`…) count as uses of the operation.
 * `output` is the directory kiln generates into.
 */
export async function findUsages(root: string, operations: string[], output: string, ignore: string[] = []): Promise<Usages> {
  const files = await listFiles(root, [...ignore, output]);
  const ts = operations.length ? await loadTypeScript(root) : undefined;
  if (!ts) return { sites: await searchText(files, operations), exact: false };

  const generated = resolve(output) + sep;
  const operationOf = new Map<string, string>();
  for (const suffix of DERIVED) for (const operation of operations) if (!operationOf.has(operation + suffix)) operationOf.set(operation + suffix, operation);

  let options: import('typescript').CompilerOptions = {};
  const configPath = ts.findConfigFile(resolve(root), ts.sys.fileExists);
  if (configPath) {
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    if (!read.error) options = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(configPath)).options;
  }
  if (options.moduleResolution === undefined) {
    options.module = ts.ModuleKind.ESNext;
    options.moduleResolution = ts.ModuleResolutionKind.Bundler;
  }
  const program = ts.createProgram(
    files.filter((file) => TS_EXTENSIONS.has(extname(file))),
    { ...options, allowJs: true, noEmit: true, skipLibCheck: true },
  );
  // If no import reached the generated code, the project's settings do not resolve it and
  // symbols would silently find nothing. A text search is the better answer then.
  if (!program.getSourceFiles().some((source) => resolve(source.fileName).startsWith(generated))) {
    return { sites: await searchText(files, operations), exact: false };
  }
  const checker = program.getTypeChecker();
  const wanted = new Set(files.map((file) => resolve(file)));

  const sites = await searchText(files.filter((file) => !TS_EXTENSIONS.has(extname(file))), operations);
  for (const source of program.getSourceFiles()) {
    const file = resolve(source.fileName);
    if (!wanted.has(file)) continue;
    let lines: string[] | undefined;
    const visit = (node: import('typescript').Node): void => {
      if (ts.isIdentifier(node)) {
        let symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent)
          : checker.getSymbolAtLocation(node);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        const operation = symbol && operationOf.get(symbol.name);
        if (operation && symbol!.declarations?.some((declaration) => resolve(declaration.getSourceFile().fileName).startsWith(generated))) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
          lines ??= source.text.split('\n');
          add(sites, operation, { file, line: line + 1, text: (lines[line] ?? '').trim() });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  for (const list of sites.values()) list.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  return { sites, exact: true };
}
