import type { Command } from 'commander';
import { listModelsView, loadConfig, switchRoleModel } from '../config.js';

export function registerModelCommands(program: Command): void {
  const modelCmd = program
    .command('model')
    .description('Inspect configured CLI subscription & API fallback models');

  modelCmd
    .command('list')
    .alias('ls')
    .description('List all configured models and current role bindings')
    .option('--json', 'Output machine-readable JSON', false)
    .action((opts: { json?: boolean }) => {
      const config = loadConfig();
      const entries = listModelsView(config);

      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify({ roles: config.roles, models: entries }, null, 2)}\n`,
        );
        return;
      }

      process.stdout.write('Current Role Bindings:\n');
      process.stdout.write(`  critic         : ${config.roles.critic}\n`);
      process.stdout.write(`  judge          : ${config.roles.judge}\n`);
      process.stdout.write(`  delta          : ${config.roles.delta}\n`);
      process.stdout.write(`  code_reviewers : ${config.roles.code_reviewers.join(', ')}\n\n`);

      process.stdout.write('Available Models:\n');
      for (const entry of entries) {
        const modeTag = entry.billingMode === 'subscription-cli' ? 'SUBSCRIPTION' : 'API-KEY';
        const usedBy =
          entry.activeRoles.length > 0 ? ` [active: ${entry.activeRoles.join(', ')}]` : '';
        const target = entry.definition.command
          ? `${entry.definition.command} (${entry.definition.model})`
          : `${entry.definition.provider ?? 'api'} (${entry.definition.model})`;
        process.stdout.write(`  * ${entry.id.padEnd(16)} [${modeTag}] ${target}${usedBy}\n`);
        if (entry.definition.description) {
          process.stdout.write(`      ${entry.definition.description}\n`);
        }
      }
    });

  program
    .command('use')
    .description(
      'Hot-switch the model for a role (critic | judge | delta | code_reviewers) in ~/.dev-council/config.yaml',
    )
    .argument('<role>', 'Target role: critic, judge, delta, or code (code_reviewers)')
    .argument(
      '<model>',
      'Model ID from `council model list` (comma-separated allowed for `code` / `code_reviewers`)',
    )
    .option('--json', 'Output machine-readable JSON', false)
    .action((role: string, model: string, opts: { json?: boolean }) => {
      const res = switchRoleModel(role, model);

      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        return;
      }

      const prevStr = Array.isArray(res.previous) ? res.previous.join(', ') : res.previous;
      const currStr = Array.isArray(res.current) ? res.current.join(', ') : res.current;
      process.stdout.write(`Updated role "${res.role}": ${prevStr} -> ${currStr}\n`);
      if (res.alsoUpdatedDelta) {
        process.stdout.write(`Synced role "delta" -> ${currStr}\n`);
      }
      process.stdout.write(`Saved to ${res.configPath}\n`);
    });
}
