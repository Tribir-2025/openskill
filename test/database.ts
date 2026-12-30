import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import type { Pool } from '../src/db.ts'

// 本地执行同一份建表和业务 SQL。SQLite 单连接以事务队列代替 PostgreSQL 行锁。
export function database(path = ':memory:') {
  const sqlite = new DatabaseSync(path)
  sqlite.exec('PRAGMA foreign_keys=ON')
  sqlite.exec(readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8'))
  // The disposable load database reuses compiled SQL only. Results and
  // bindings are never reused across calls, connections or databases.
  const prepared = new Map<string, ReturnType<typeof sqlite.prepare>>()
  let pending = Promise.resolve()
  const pool: Pool = {
    async connect() {
      const previous = pending
      let release!: () => void
      pending = new Promise<void>(resolve => { release = resolve })
      await previous
      return {
        release,
        async query(sql, params = []) {
          // 单连接的事务队列已互斥，真实的跨连接锁另由 PostgreSQL 用例验证。
          if(sql==='SELECT pg_advisory_xact_lock(hashtextextended($1,0))')return {rows:[]}
          let statement = prepared.get(sql)
          if (!statement) {
            statement = sqlite.prepare(sql.replace(/ FOR (?:UPDATE|SHARE)\b/g, '').replaceAll('question_json::jsonb','question_json'))
            if (path === '' && prepared.size < 128 && sql.length <= 4096) prepared.set(sql, statement)
          }
          const values = Object.fromEntries(params.map((v,i) => ['$' + (i + 1), v]))
          return { rows: statement.all(values) }
        }
      }
    }
  }
  return { pool, sqlite }
}
