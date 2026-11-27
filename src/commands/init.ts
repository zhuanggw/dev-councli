import type { Command } from 'commander';
import { initConfig } from '../config.js';
import { resolveWorkspace } from '../workspace.js';

export interface InitCommandOptions {
  force?: boolean;
  json?: boolean;
  cwd?: string;
  homeDir?: string;
}

export function registerInitCommand(program: Command): void {
  program
    .command('init')
    .description('Initialize ~/.dev-council/config.yaml and configure workspace Git excludes')
    .option('-f, --force', 'Overwrite existing ~/.dev-council/config.yaml with fresh defaults', false)
    .option('--json', 'Output machine-readable JSON', false)
    .action((opts: { force?: boolean; json?: boolean }) => {
      const configRes = initConfig({ force: Boolean(opts.force) });
      const workspace = resolveWorkspace(process.cwd(), { ensureExclude: true });

      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              configPath: configRes.configPath,
              promptsDir: configRes.promptsDir,
              created: configRes.created,
              roles: configRes.config.roles,
              workspace,
            },
            null,
            2,
          )}\n`,
        );
        return;
      }

      const statusLabel = configRes.created ? 'Created' : 'Loaded existing';
      process.stdout.write(`${statusLabel} global config: ${configRes.configPath}\n`);
      process.stdout.write(`Custom prompt overrides dir: ${configRes.promptsDir}\n\n`);

      process.stdout.write('Active Role Bindings:\n');
      process.stdout.write(`  critic         -> ${configRes.config.roles.critic}\n`);
      process.stdout.write(`  judge          -> ${configRes.config.roles.judge}\n`);
      process.stdout.write(`  delta          -> ${configRes.config.roles.delta}\n`);
      process.stdout.write(
        `  code_reviewers -> ${configRes.config.roles.code_reviewers.join(', ')}\n\n`,
      );

      process.stdout.write(`Detected Workspace Mode: ${workspace.mode}\n`);
      process.stdout.write(`Workspace Root:          ${workspace.rootDir}\n`);
      process.stdout.write(`Workflow Artifact Dir:   ${workspace.devFlowDir}\n`);

      if (workspace.repos.length > 0) {
        process.stdout.write('Repositories (.git/info/exclude configured):\n');
        for (const repo of workspace.repos) {
          const excludeTag = repo.excludeConfigured ? 'excluded' : 'pending';
          process.stdout.write(
            `  - [${repo.role}] ${repo.name} (${repo.stack}) -> ${repo.path} [${excludeTag}]\n`,
          );
        }
      } else {
        process.stdout.write(
          'No Git repository detected in current directory. Open a repo or parent folder, or run `council link <paths...>`.\n',
        );
      }
    });
}
