import type { Command } from 'commander';
import type { RepoRole, WorkspaceInfo } from '../types.js';
import {
  linkRepositories,
  resolveWorkspace,
  unlinkRepositories,
  type LinkRepoInput,
} from '../workspace.js';

const EXPLICIT_ROLE_PREFIXES: Record<string, RepoRole> = {
  frontend: 'frontend',
  vue: 'frontend',
  backend: 'backend',
  python: 'backend',
  go: 'go-service',
  'go-service': 'go-service',
  repo: 'repo',
};

function parsePositionalLinkArg(rawArg: string): LinkRepoInput {
  const eqIndex = rawArg.indexOf('=');
  if (eqIndex > 0) {
    const maybeRole = rawArg.slice(0, eqIndex).trim().toLowerCase();
    const targetPath = rawArg.slice(eqIndex + 1).trim();
    const mappedRole = EXPLICIT_ROLE_PREFIXES[maybeRole];
    if (mappedRole && targetPath) {
      return { path: targetPath, roleOverride: mappedRole };
    }
  }
  return { path: rawArg };
}

function printWorkspaceSummary(workspace: WorkspaceInfo): void {
  process.stdout.write(`Workspace Mode: ${workspace.mode}\n`);
  process.stdout.write(`Primary Root:   ${workspace.rootDir}\n`);
  process.stdout.write(`.dev-flow Path: ${workspace.devFlowDir}\n`);
  if (workspace.linkedGroupId) {
    process.stdout.write(`Link Group ID:  ${workspace.linkedGroupId}\n`);
  }

  if (workspace.repos.length === 0) {
    process.stdout.write('Repositories:   (none detected)\n');
    return;
  }

  process.stdout.write(`Repositories (${workspace.repos.length}):\n`);
  for (const repo of workspace.repos) {
    const excludeStatus = repo.excludeConfigured ? '.git/info/exclude ok' : 'exclude missing';
    process.stdout.write(
      `  - [${repo.role.padEnd(10)}] ${repo.name} (${repo.stack}) -> ${repo.path} (${excludeStatus})\n`,
    );
  }
}

export interface LinkCliOptions {
  frontend?: string;
  backend?: string;
  go?: string;
  name?: string;
  unlink?: boolean;
  clear?: boolean;
  json?: boolean;
}

export function registerLinkCommands(program: Command): void {
  program
    .command('link')
    .description('Bind scattered multi-repo paths permanently and configure .git/info/exclude')
    .argument('[paths...]', 'Repository paths (or role=path, e.g. frontend=../web)')
    .option('--frontend <path>', 'Explicitly bind a frontend (Vue) repository path')
    .option('--backend <path>', 'Explicitly bind a backend (Python) repository path')
    .option('--go <path>', 'Explicitly bind a Go service repository path')
    .option('-n, --name <name>', 'Optional project group display name')
    .option('--unlink', 'Remove specified repository paths from the current linked workspace', false)
    .option('--clear', 'Clear the entire linked workspace binding for the current directory', false)
    .option('--json', 'Output machine-readable JSON', false)
    .action((paths: string[], opts: LinkCliOptions) => {
      const cwd = process.cwd();

      if (opts.clear || opts.unlink) {
        const unlinkTargets = [...paths.map((p) => parsePositionalLinkArg(p).path)];
        if (opts.frontend) unlinkTargets.push(opts.frontend);
        if (opts.backend) unlinkTargets.push(opts.backend);
        if (opts.go) unlinkTargets.push(opts.go);

        if (!opts.clear && unlinkTargets.length === 0) {
          throw new Error(
            '`--unlink` requires at least one repository path. Use `council link --clear` to remove the entire linked workspace group.',
          );
        }

        const removed = unlinkRepositories(cwd, {
          clearAll: Boolean(opts.clear),
          targetPaths: unlinkTargets,
        });
        const updatedWorkspace = resolveWorkspace(cwd, { ensureExclude: true });
        if (opts.json) {
          process.stdout.write(
            `${JSON.stringify({ unlinked: removed, workspace: updatedWorkspace }, null, 2)}\n`,
          );
          return;
        }
        process.stdout.write(
          removed
            ? 'Updated linked workspace bindings.\n'
            : 'No matching linked workspace binding found.\n',
        );
        printWorkspaceSummary(updatedWorkspace);
        return;
      }

      const targets: LinkRepoInput[] = paths.map(parsePositionalLinkArg);
      if (opts.frontend) {
        targets.push({ path: opts.frontend, roleOverride: 'frontend' });
      }
      if (opts.backend) {
        targets.push({ path: opts.backend, roleOverride: 'backend' });
      }
      if (opts.go) {
        targets.push({ path: opts.go, roleOverride: 'go-service' });
      }

      const workspace = linkRepositories(cwd, targets, { name: opts.name });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(workspace, null, 2)}\n`);
        return;
      }

      process.stdout.write('Linked multi-repository workspace saved.\n');
      printWorkspaceSummary(workspace);
    });

  program
    .command('project')
    .description('Inspect detected single/multi-repo workspace layout and repository roles')
    .option('--json', 'Output machine-readable JSON', false)
    .action((opts: { json?: boolean }) => {
      const workspace = resolveWorkspace(process.cwd(), { ensureExclude: true });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(workspace, null, 2)}\n`);
        return;
      }
      printWorkspaceSummary(workspace);
    });
}
