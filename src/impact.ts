import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';

export interface CallSite {
  file: string;
  line: number;
  text: string;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.turbo', '.cache']);
const EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.astro']);
const MAX_BYTES = 1_000_000;

/**
 * Finds where the given identifiers are used under `root`. This is a word-boundary
 * text search, not a type-aware one: it can match a comment or an unrelated
 * symbol with the same name, and it cannot see through re-exports under a new name.
 */
export async function findCallSites(
  root: string,
  symbols: string[],
  ignore: string[] = [],
): Promise<Map<string, CallSite[]>> {
  const found = new Map<string, CallSite[]>();
  if (!symbols.length) return found;
  const ignored = new Set(ignore.map((path) => resolve(path)));
  const escaped = symbols.map((symbol) => symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(?<![\\w$])(${escaped.join('|')})(?![\\w$])`, 'g');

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
        continue;
      }
      if (!entry.isFile() || !EXTENSIONS.has(extname(entry.name))) continue;
      if ((await stat(full)).size > MAX_BYTES) continue;
      const lines = (await readFile(full, 'utf8')).split('\n');
      lines.forEach((text, index) => {
        for (const match of text.matchAll(pattern)) {
          const list = found.get(match[1]!) ?? [];
          if (!list.some((site) => site.file === full && site.line === index + 1)) {
            list.push({ file: full, line: index + 1, text: text.trim() });
          }
          found.set(match[1]!, list);
        }
      });
    }
  };

  await walk(resolve(root));
  return found;
}
