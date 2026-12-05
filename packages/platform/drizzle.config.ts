import { defineConfig } from 'drizzle-kit';

// Generates the platform's own migrations (outbox, inbox, projection_cursor). No database is needed to generate.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/events/tables.ts',
  out: './drizzle',
});
