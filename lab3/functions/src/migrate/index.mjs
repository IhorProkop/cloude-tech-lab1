import { readFile } from 'node:fs/promises';
import { executeStatement, queryJson } from '../shared/data-api.mjs';
import { logJson } from '../shared/log.mjs';

const SCHEMA_FILE = new URL('./schema.sql', import.meta.url);

function splitStatements(sql) {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function describeMeasurementsTable() {
  const columns = await queryJson(
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'measurements'
      ORDER BY ordinal_position`,
  );
  const constraints = await queryJson(
    `SELECT conname AS name, pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
      WHERE conrelid = 'public.measurements'::regclass
      ORDER BY conname`,
  );
  return {
    columns: columns.map((column) => `${column.column_name} ${column.data_type}${column.is_nullable === 'NO' ? ' not null' : ''}`),
    constraints: constraints.map((constraint) => `${constraint.name}: ${constraint.definition}`),
  };
}

export async function handler(event = {}) {
  const statements = splitStatements(await readFile(SCHEMA_FILE, 'utf8'));
  for (const statement of statements) {
    await executeStatement(statement);
  }
  const table = await describeMeasurementsTable();
  const result = { schemaSha256: event.schema_sha256 ?? null, statementsApplied: statements.length, ...table };
  logJson({ event: 'migration-applied', ...result });
  return result;
}
