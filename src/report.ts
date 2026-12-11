import { relative } from 'node:path';
import type { Change, Level } from './diff.ts';
import type { CallSite } from './impact.ts';

const LABEL: Record<Level, string> = { breaking: 'BREAKING', warning: 'WARNING ', info: 'info    ' };
const MAX_SITES = 10;

export function summarize(changes: Change[]): string {
  const count = (level: Level) => changes.filter((change) => change.level === level).length;
  return `${count('breaking')} breaking, ${count('warning')} warning, ${count('info')} info`;
}

/** Operations whose generated function has a breaking change: the names worth searching the codebase for. */
export function brokenOperations(changes: Change[]): string[] {
  return [...new Set(changes.filter((change) => change.level === 'breaking').map((change) => change.operation))];
}

export function formatChanges(changes: Change[], sites?: Map<string, CallSite[]>, cwd = process.cwd()): string {
  if (!changes.length) return 'No API changes.';
  const lines = [summarize(changes), ''];
  for (const change of changes) {
    lines.push(`  ${LABEL[change.level]}  ${change.operation}  ${change.where}: ${change.message}`);
  }
  if (sites) {
    const broken = brokenOperations(changes);
    const used = broken.filter((name) => sites.get(name)?.length);
    if (broken.length) lines.push('');
    if (broken.length && !used.length) lines.push('No call sites found for the broken operations.');
    for (const name of used) {
      const list = sites.get(name)!;
      lines.push(`Call sites to check for ${name} (${list.length}):`);
      for (const site of list.slice(0, MAX_SITES)) {
        lines.push(`  ${relative(cwd, site.file)}:${site.line}  ${site.text.slice(0, 100)}`);
      }
      if (list.length > MAX_SITES) lines.push(`  …and ${list.length - MAX_SITES} more`);
    }
  }
  return lines.join('\n');
}
