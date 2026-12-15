import { spawnSync } from 'node:child_process';
import path from 'node:path';

const testFiles = [
  'src/lib/coreEngine.test.ts',
  'src/server/platformPhases.test.ts',
  'src/server/enterpriseHardening.test.ts',
  'src/server/selfHosted.test.ts',
];

const tsxCli = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');

const result = spawnSync(process.execPath, [tsxCli, '--test', ...testFiles], {
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_ENV: 'test',
  },
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
