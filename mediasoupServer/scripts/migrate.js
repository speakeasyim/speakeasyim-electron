#!/usr/bin/env node

import { runMigrations, getMigrationStatus } from '../lib/kyselyMigrations.js';
import { runMigrationCommand, runMigrations as runServerMigrations } from './runMigrations.js';
import { ensureEnvironmentLoaded } from '../lib/envBootstrap.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { NO_MIGRATIONS } from 'kysely';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
ensureEnvironmentLoaded();

const KYSELY_MIGRATIONS_DIR = path.resolve(__dirname, '../migrations/kysely');

async function main() {
  const command = process.argv[2] || 'up';
  
  if (!['up', 'latest', 'down', 'rollback', 'reset', 'status'].includes(command)) {
    console.error(`Unknown command: ${command}`);
    console.log('Available commands:');
    console.log('  up/latest    - Run all pending migrations');
    console.log('  down/rollback - Rollback last migration');
    console.log('  reset        - Rollback all migrations');
    console.log('  status       - Show migration status');
    process.exit(1);
  }
  try {
    await runMigrationCommand(async () => {
      switch (command) {
        case 'up':
        case 'latest':
          console.log('📦 Running pending migrations...');
          await runServerMigrations();
          break;

        case 'down':
        case 'rollback':
          console.log('⏪ Rolling back last migration...');
          await runMigrations({
            direction: 'down',
            migrationsPath: KYSELY_MIGRATIONS_DIR
          });
          break;

        case 'reset':
          console.log('🔄 Rolling back all migrations...');
          await runMigrations({
            direction: 'down',
            target: NO_MIGRATIONS,
            migrationsPath: KYSELY_MIGRATIONS_DIR
          });
          break;

        case 'status':
          console.log('📋 Checking migration status...');
          await getMigrationStatus();
          break;
      }
    });
    console.log('✅ Done');
    process.exit(0);
  } catch (error) {
    console.error('❌ Migration failed:', error);
    process.exit(1);
  }
}

main();
