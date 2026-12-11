/**
 * Manual check, not part of `npm test`: generates a client from the downloaded GitHub spec,
 * calls the live public API without credentials, and prints any drift from the spec.
 * Run: node test/real-live.ts   (needs test/.tmp/real/specs/github.json)
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { QueryClient } from '@tanstack/query-core';
import { client, drift as driftPlugin, generate, mocks, query, types, zod } from '../src/index.ts';

const root = join(import.meta.dirname, '..');
const out = join(root, 'test/.tmp/real/out/github-live');
await generate(
  {
    input: 'test/.tmp/real/specs/github.json',
    output: out,
    importExtension: '.ts',
    plugins: [types(), client(), driftPlugin(), query(), zod(), mocks()],
  },
  { cwd: root },
);

// The generated client is plain TypeScript that Node imports directly.
const api: any = await import(pathToFileURL(join(out, 'index.ts')).href);
const drift: any = await import(pathToFileURL(join(out, 'drift.ts')).href);

api.configure({ baseUrl: 'https://api.github.com', headers: { 'user-agent': 'openapi-client-test' } });
let driftCount = 0;
drift.enableDriftDetection((report: any) => {
  driftCount++;
  console.log(`  DRIFT ${report.operation} (${report.status})`);
  for (const issue of report.issues.slice(0, 8)) console.log(`    ${issue.path}: ${issue.message}`);
  if (report.issues.length > 8) console.log(`    …and ${report.issues.length - 8} more`);
});

const calls: Array<[string, () => Promise<any>, (result: any) => unknown]> = [
  ['reposGet', () => api.reposGet({ path: { owner: 'octocat', repo: 'Hello-World' } }), (r) => r.data?.full_name],
  ['reposGet (missing)', () => api.reposGet({ path: { owner: 'octocat', repo: 'no-such-repo-xyz' } }), (r) => r.error?.message],
  ['usersGetByUsername', () => api.usersGetByUsername({ path: { username: 'octocat' } }), (r) => r.data?.login],
  ['reposListForUser', () => api.reposListForUser({ path: { username: 'octocat' }, query: { per_page: 3, sort: 'updated' } }), (r) => r.data?.length],
  ['issuesListForRepo', () => api.issuesListForRepo({ path: { owner: 'octocat', repo: 'Hello-World' }, query: { per_page: 3, state: 'all' } }), (r) => r.data?.length],
  ['reposListCommits', () => api.reposListCommits({ path: { owner: 'octocat', repo: 'Hello-World' }, query: { per_page: 2 } }), (r) => r.data?.[0]?.sha],
  ['metaGetZen', () => api.metaGetZen(), (r) => typeof r.data],
  ['metaRoot', () => api.metaRoot(), (r) => typeof r.data?.current_user_url],
  ['licensesGetAllCommonlyUsed', () => api.licensesGetAllCommonlyUsed(), (r) => r.data?.length],
  ['gitignoreGetAllTemplates', () => api.gitignoreGetAllTemplates(), (r) => r.data?.length],
];

for (const [name, call, pick] of calls) {
  const result = await call();
  console.log(`${result.ok ? 'ok ' : 'err'} ${result.status} ${name} → ${JSON.stringify(pick(result))}`);
}
console.log(`\n${calls.length} live calls, ${driftCount} with drift reported.`);

// Zod schemas against live data.
const schemas: any = await import(pathToFileURL(join(out, 'zod.ts')).href);
const live: Array<[string, any]> = [
  ['FullRepository', (await api.reposGet({ path: { owner: 'octocat', repo: 'Hello-World' } })).data],
  ['PublicUser', (await api.usersGetByUsername({ path: { username: 'octocat' } })).data],
  ['Commit', (await api.reposListCommits({ path: { owner: 'octocat', repo: 'Hello-World' }, query: { per_page: 1 } })).data[0]],
  ['BasicError', (await api.reposGet({ path: { owner: 'octocat', repo: 'no-such-repo-xyz' } })).error],
];
for (const [name, value] of live) {
  const result = schemas[name].safeParse(value);
  console.log(`zod ${name}: ${result.success ? 'accepts the live response' : `REJECTS: ${JSON.stringify(result.error.issues[0])}`}`);
}

// Generated infinite query options driving a real TanStack QueryClient against live pages.
const queries: any = await import(pathToFileURL(join(out, 'queries.ts')).href);
const queryClient = new QueryClient();
const pages = await queryClient.fetchInfiniteQuery({
  ...queries.reposListForUserInfiniteQuery({ path: { username: 'octocat' }, query: { per_page: 3 } }),
  pages: 5,
});
const names = pages.pages.flat().map((repo: any) => repo.name);
console.log(`infinite query: ${pages.pages.length} pages (page params ${JSON.stringify(pages.pageParams)}), ${names.length} repos, ${new Set(names).size} distinct`);
queryClient.clear();
console.log(`${driftCount} responses with drift in total.`);
