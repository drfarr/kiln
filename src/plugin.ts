import { readFileSync } from 'node:fs';
import type { ApiModel } from './ir.ts';

export interface GeneratedFile {
  /** Path relative to the output directory. */
  path: string;
  content: string;
}

export interface PluginContext {
  model: ApiModel;
  /** Names of every plugin in this run, so one generator can tell whether another will use its output. */
  plugins: string[];
  /** Import specifier for a sibling generated file, for example `importPath('types')`. */
  importPath: (name: string) => string;
  /** Reads one of kiln's runtime templates, with its imports rewritten for the output. */
  template: (name: string) => string;
}

/** A generator is a function from the model to files. It never touches the disk. */
export interface Plugin {
  name: string;
  generate: (context: PluginContext) => GeneratedFile[] | Promise<GeneratedFile[]>;
}

export function createContext(model: ApiModel, importExtension: string, plugins: string[] = []): PluginContext {
  return {
    model,
    plugins,
    importPath: (name) => `./${name}${importExtension}`,
    template: (name) =>
      readFileSync(new URL(`../templates/${name}`, import.meta.url), 'utf8').replace(
        /(from\s+')(\.\/[\w-]+)\.ts(')/g,
        `$1$2${importExtension}$3`,
      ),
  };
}
