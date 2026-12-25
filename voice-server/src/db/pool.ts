import { Pool, PoolClient } from "pg";
import { config, isProductionEnv } from "../config.js";

let activePool: Pool | null = null;

function shouldUseSsl(connectionString: string): boolean {
  if (/127\.0\.0\.1|localhost/i.test(connectionString)) return false;
  if (/sslmode=disable/i.test(connectionString)) return false;
  return true;
}

export function getDbPool(): Pool | null {
  if (activePool) return activePool;
  const connStr = (process.env.DATABASE_URL ?? config.db.databaseUrl ?? "").trim();
  if (!connStr) return null;
  activePool = new Pool({
    connectionString: connStr,
    max: 15,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 8_000,
    ssl: shouldUseSsl(connStr) ? { rejectUnauthorized: false } : undefined,
  });
  return activePool;
}

export function setDbPoolForTest(pool: Pool | null): void {
  activePool = pool;
}

export function isPgConfigured(): boolean {
  return Boolean(activePool || (process.env.DATABASE_URL ?? config.db.databaseUrl ?? "").trim());
}

export function assertProductionDatabaseConfigured(): void {
  if (isProductionEnv() && !isPgConfigured()) {
    throw new Error(
      "FATAL: DATABASE_URL is required in production. In-memory fallback is disabled."
    );
  }
}

export async function closeDbPool(): Promise<void> {
  if (activePool) {
    const p = activePool;
    activePool = null;
    await p.end();
  }
}

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const pool = getDbPool();
  if (!pool) {
    throw new Error("PostgreSQL pool is not configured (DATABASE_URL missing).");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve original error if rollback also fails
    }
    throw err;
  } finally {
    client.release();
  }
}
