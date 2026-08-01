// apps/api/db/migrate.js
//
// Applies every migration in drizzle/ in order, tracked in the
// __drizzle_migrations table. Connects as the migration-owning role
// (DATABASE_URL) — this is the one legitimate use of that role outside
// drizzle-kit itself; everything else in this app connects through
// db/client.js as procurebot_app. Not imported by any route or script;
// run directly (`npm run db:migrate`) or in a deploy step.

import 'dotenv/config';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not set. See .env.example.');
}

const migrationClient = postgres(process.env.DATABASE_URL, { max: 1 });

try {
  await migrate(drizzle(migrationClient), { migrationsFolder: './drizzle' });
  console.log('Migrations applied.');
} finally {
  await migrationClient.end();
}
