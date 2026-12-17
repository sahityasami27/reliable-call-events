import { Pool, PoolClient } from 'pg';

export const adminPool = new Pool({ connectionString: process.env.ADMIN_DATABASE_URL });
export const appPool = new Pool({ connectionString: process.env.APP_DATABASE_URL });

export async function withWorkspace<T>(
  workspaceId: string,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.current_workspace_id', $1, true)`, [workspaceId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}