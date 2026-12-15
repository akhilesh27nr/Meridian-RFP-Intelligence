#!/usr/bin/env node
import readline from 'node:readline';
import { closeDatabasePool, isPostgresConfigured } from '../src/server/db/pool.ts';
import { localAuthService, validatePasswordStrength } from '../src/server/localAuthService.ts';

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        out[key] = next;
        i += 1;
      } else {
        out[key] = 'true';
      }
    }
  }
  return out;
}

function promptQuestion(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (!isPostgresConfigured() && process.env.MERIDIAN_ALLOW_MEMORY_BOOTSTRAP !== 'true') {
    console.error(
      'ERROR: DATABASE_URL is not set. Configure PostgreSQL DATABASE_URL in .env before bootstrapping an admin account.',
    );
    process.exit(1);
  }

  let orgName = args.org || process.env.MERIDIAN_ORG_NAME || '';
  const orgId = args['org-id'] || process.env.MERIDIAN_ORG_ID || undefined;
  let email = args.email || process.env.MERIDIAN_ADMIN_EMAIL || '';
  let displayName = args.name || process.env.MERIDIAN_ADMIN_NAME || '';
  let password = args.password || process.env.MERIDIAN_ADMIN_PASSWORD || '';

  if (process.stdin.isTTY) {
    if (!orgName) orgName = (await promptQuestion('Organization Name (e.g. Example Corp): ')) || 'Example Corp';
    if (!email) email = await promptQuestion('Admin Email: ');
    if (!displayName) displayName = (await promptQuestion('Admin Display Name: ')) || 'Organization Administrator';
    if (!password) {
      password = await promptQuestion(
        'Admin Password (min 12 chars, upper, lower, digit, symbol): ',
      );
    }
  }

  if (!orgName || !email || !password) {
    console.error(
      'Usage: node scripts/bootstrapAdmin.ts --org "Example Corp" --email admin@example.com --name "Jane Admin" --password "StrongPassword!123"',
    );
    console.error(
      'Or set MERIDIAN_ORG_NAME, MERIDIAN_ADMIN_EMAIL, MERIDIAN_ADMIN_NAME, and MERIDIAN_ADMIN_PASSWORD.',
    );
    process.exit(1);
  }

  const strengthErr = validatePasswordStrength(password);
  if (strengthErr) {
    console.error(`ERROR: ${strengthErr}`);
    process.exit(1);
  }

  try {
    const result = await localAuthService.bootstrapInitialAdmin({
      orgName,
      orgId,
      email,
      password,
      displayName: displayName || email.split('@')[0],
    });
    console.log('Meridian initial administrator created successfully:');
    console.log(`  Organization ID : ${result.orgId}`);
    console.log(`  Organization    : ${result.orgName}`);
    console.log(`  User ID         : ${result.user.id}`);
    console.log(`  Email           : ${result.user.email}`);
    console.log(`  Role            : ${result.membership.role}`);
    console.log('\nYou can now sign in at the Meridian web UI using this email and password.');
  } catch (err) {
    console.error('Bootstrap failed:', err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    await closeDatabasePool();
  }
}

void main();
