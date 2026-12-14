import { neon, NeonQueryPromise, types, type NeonQueryFunction } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import pg from 'pg'
import * as schema from './schema.js'

export type Database = ReturnType<typeof createDb>

/** 连接选择只发生在这里，两种传输共用 Drizzle 的查询构建和结果映射。 */
export function createDb(connectionString: string, driver: 'neon' | 'postgres' = 'neon') {
  if (!connectionString) {
    throw new Error('createDb 需要非空的连接串（通常来自 env.DATABASE_URL）')
  }
  return drizzle(
    driver === 'postgres' ? createPostgresQueryClient(connectionString) : neon(connectionString),
    { schema },
  )
}

/** 实现 Drizzle neon-http 会话所用的两个客户端方法，保留 batch 的原子语义。 */
function createPostgresQueryClient(connectionString: string) {
  const pool = new pg.Pool({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
    types,
  })
  pool.on('error', (error) => console.error('[postgres] 空闲连接失效', error.name))

  function execute(
    connection: pg.Pool | pg.PoolClient,
    statement: string,
    params: unknown[],
    arrayMode?: boolean,
  ) {
    const config = {
      text: statement,
      values: params,
      rowMode: arrayMode ? ('array' as const) : undefined,
    }
    return connection.query(config)
  }

  function query(statement: string, params: unknown[], opts: { arrayMode?: boolean }) {
    return new NeonQueryPromise(
      () => execute(pool, statement, params, opts.arrayMode),
      { query: statement, params },
      opts,
    )
  }

  async function transaction(queries: ReturnType<typeof query>[]) {
    const connection = await pool.connect()
    let discard = false
    try {
      await connection.query('BEGIN')
      const results = []
      for (const { queryData, opts } of queries) {
        if (!('query' in queryData)) throw new Error('批量查询需要参数化 SQL')
        results.push(await execute(connection, queryData.query, queryData.params, opts?.arrayMode))
      }
      await connection.query('COMMIT')
      return results
    } catch (error) {
      await connection.query('ROLLBACK').catch(() => {
        discard = true
      })
      throw error
    } finally {
      connection.release(discard)
    }
  }

  // Drizzle 的声明要求可调用的 Neon SQL 模板，实际会话只使用 query 和 transaction。
  return { query, transaction } as unknown as NeonQueryFunction<false, false>
}
