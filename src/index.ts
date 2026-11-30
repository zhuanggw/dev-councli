#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { assertNotRecursiveChild } from './adapters/index.js';
import { registerChecklistCommand } from './commands/checklist.js';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerInitCommand } from './commands/init.js';
import { registerInstallCommand } from './commands/install.js';
import { registerLinkCommands } from './commands/link.js';
import { registerModelCommands } from './commands/model.js';
import { registerReviewCodeCommand } from './commands/review-code.js';
import { registerReviewDesignCommand } from './commands/review-design.js';
import { registerStartCommand } from './commands/start.js';
import { registerStatusCommand } from './commands/status.js';
import { installGlobalSignalHandlers } from './process-cleanup.js';
import { CliExitError } from './types.js';

export const COUNCIL_VERSION = '0.1.0';

export function createProgram(): Command {
  const program = new Command();

  program
    .name('council')
    .description(
      'Subscription-first multi-model design & code review CLI for Vue/Python/Go SaaS workflows',
    )
    .version(COUNCIL_VERSION);

  registerInitCommand(program);
  registerInstallCommand(program);
  registerDoctorCommand(program);
  registerModelCommands(program);
  registerLinkCommands(program);
  registerStartCommand(program);
  registerReviewDesignCommand(program);
  registerReviewCodeCommand(program);
  registerChecklistCommand(program);
  registerStatusCommand(program);

  return program;
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  assertNotRecursiveChild(process.env);
  installGlobalSignalHandlers();
  const program = createProgram();
  await program.parseAsync(argv);
}

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    const currentFile = realpathSync(fileURLToPath(import.meta.url));
    const invokedFile = realpathSync(entryArg);
    return currentFile === invokedFile;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runCli(process.argv).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = err instanceof CliExitError ? err.exitCode : 1;
  });
}
