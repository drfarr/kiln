#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, type Config } from './config.ts';
import { diffModels, type Change } from './diff.ts';
import { generate, loadSpec } from './generate.ts';
import { findCallSites, findUsages, type CallSite } from './impact.ts';
import { parseSpec } from './parse.ts';
import type { Plugin } from './plugin.ts';
import { client } from './plugins/client.ts';
import { drift } from './plugins/drift.ts';
import { mocks } from './plugins/mocks.ts';
import { pages } from './plugins/pages.ts';
import { query } from './plugins/query.ts';
import { types } from './plugins/types.ts';
import { zod } from './plugins/zod.ts';
import { brokenOperations, formatChanges } from './report.ts';

const BUILT_IN: Record<string, () => Plugin> = { types, client, drift, query, pages, zod, mocks };

const HELP = `kiln: OpenAPI to TypeScript, with a changelog of what each spec change breaks.

Usage
  kiln generate [--input <spec> --output <dir>] [--config <file>] [--check]
  kiln diff <old-spec> <new-spec> [--src <dir>] [--json]

generate
  Writes types, a fetch client and a drift detector into the output directory.
  If it has generated there before, it prints what changed in the API since then
  and where your code calls anything that broke.
  --check      Write nothing; exit 1 if the output is out of date. For CI.
  --plugins    Comma-separated generators. Default: types,client,drift.
               Also available: query (TanStack Query), pages, zod, mocks.
  --src <dir>  Where to look for call sites. Default: the current directory.
               With TypeScript installed, usages are found by symbol, not by text.

diff
  Compares two specs and exits 1 if the change is breaking for client code.
  --json       Print the changes as JSON.

Without --input and --output, kiln reads kiln.config.ts (or .mjs, .js).`;

/** With `output` (the generated directory) the search follows symbols; without it, it is a text search. */
async function callSites(changes: Change[], src: string | false | undefined, cwd: string, output?: string) {
  const broken = brokenOperations(changes);
  if (src === false || !broken.length) return undefined;
  const root = resolve(cwd, src ?? '.');
  return output ? (await findUsages(root, broken, output)).sites : findCallSites(root, broken);
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      input: { type: 'string', short: 'i' },
      output: { type: 'string', short: 'o' },
      src: { type: 'string' },
      plugins: { type: 'string' },
      check: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...rest] = positionals;
  const cwd = process.cwd();

  if (values.help || !command) {
    console.log(HELP);
    return command || values.help ? 0 : 1;
  }

  if (command === 'generate') {
    const fromFile = values.input && values.output && !values.config ? undefined : await loadConfig(cwd, values.config);
    const config = { ...fromFile, ...(values.input && { input: values.input }), ...(values.output && { output: values.output }) };
    if (values.plugins) {
      config.plugins = values.plugins.split(',').map((name) => {
        const create = BUILT_IN[name.trim()];
        if (!create) throw new Error(`Unknown plugin "${name}". Built in: ${Object.keys(BUILT_IN).join(', ')}.`);
        return create();
      });
    }
    if (!config.input || !config.output) {
      throw new Error('Need a spec and an output directory. Pass --input and --output, or create kiln.config.ts.');
    }
    const result = await generate(config as Config, { cwd, check: values.check });
    for (const warning of result.warnings) console.warn(`warning: ${warning}`);

    const touched = result.written.length + result.removed.length;
    if (values.check) {
      if (!touched) {
        console.log('Generated code is up to date.');
        return 0;
      }
      console.error(`Generated code is out of date (${[...result.written, ...result.removed].join(', ')}). Run kiln generate.`);
      return 1;
    }

    const { operations, schemas } = result.model;
    console.log(`${operations.length} operations, ${schemas.length} schemas → ${config.output}`);
    console.log(touched ? `Wrote ${result.written.length} files, removed ${result.removed.length}.` : 'Nothing changed.');
    if (result.changes.length) {
      const sites = await callSites(result.changes, values.src ?? config.src, cwd, result.output);
      console.log(`\nAPI changes since the last generation: ${formatChanges(result.changes, sites, cwd)}`);
    }
    return 0;
  }

  if (command === 'diff') {
    const [oldSpec, newSpec] = rest;
    if (!oldSpec || !newSpec) throw new Error('Usage: kiln diff <old-spec> <new-spec>');
    const changes = diffModels(parseSpec(await loadSpec(oldSpec, cwd)), parseSpec(await loadSpec(newSpec, cwd)));
    let sites: Map<string, CallSite[]> | undefined;
    if (values.src) sites = await callSites(changes, values.src, cwd);
    if (values.json) {
      console.log(JSON.stringify({ changes, callSites: sites ? Object.fromEntries(sites) : undefined }, null, 2));
    } else {
      console.log(formatChanges(changes, sites, cwd));
    }
    return changes.some((change) => change.level === 'breaking') ? 1 : 0;
  }

  throw new Error(`Unknown command "${command}". Run kiln --help.`);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`kiln: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  },
);
