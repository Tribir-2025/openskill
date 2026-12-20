import { createHash } from 'node:crypto'

export type Connection = {
  query(sql: string, params?: (string|number|null)[]): Promise<{rows: Record<string, unknown>[]}>
  release(discard?:boolean): void
}
export type Pool = { connect(): Promise<Connection> }

export async function transaction<T>(pool: Pool, work: (db: Connection) => Promise<T>) {
  const db = await pool.connect()
  let discard=false
  try {
    await db.query('BEGIN')
    const result = await work(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    try {await db.query('ROLLBACK')} catch {discard=true}
    throw error
  } finally {
    db.release(discard)
  }
}

export function digest(value: unknown) {
  const bytes = typeof value === 'string' ? value : JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
  return createHash('sha256').update(bytes).digest('hex')
}

export class RequestError extends Error {
  readonly statusCode:number
  constructor(message:string,statusCode:number) {
    super(message)
    this.statusCode=statusCode
  }
}

export function requireThat(condition: unknown, message: string, statusCode = 403): asserts condition {
  if (!condition) throw new RequestError(message,statusCode)
}
