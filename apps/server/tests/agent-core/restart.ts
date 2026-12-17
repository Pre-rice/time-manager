import { checkpoint } from './checkpoint'
import { resume, wake } from '../../src/agent-core/durable'
import { response } from './evidence'
import { risk, judgment, correction } from './attribution'
import type { Query } from '../../src/agent-core/evidence'

// 在新进程里只有数据库和当前时间。不得把原来的账号、定时器或消息内容传给工作进程。
const { pool, store } = checkpoint(process.argv[2]!)
const now = Number(process.argv[3])
try {
  if (process.argv[4] === 'resume') {
    for (const owner of await store.pending()) {
      await resume(store, owner, now, async (_system, input) => {
        if (JSON.parse(input).本人这次说 !== '刚交了') throw new Error('恢复的原话与样例不符')
        return { date: false, scope: 'current', follow: { kind: 'report', status: 'submitted' } }
      })
    }
  }
  const owners = await store.due(now)
  const reads: string[] = []
  const lookup = async (q: Query) => {
    reads.push('模拟读取 ' + q.owner)
    return response(q, now)
  }
  const messages = await Promise.all(
    owners.map((owner) =>
      wake(
        store,
        owner,
        now,
        process.argv[4] === 'overview'
          ? async () => {
              reads.push('模拟回顾 ' + owner)
              return { picks: [1], reason: '保留开始的机会' }
            }
          : process.argv[4] === 'signal'
            ? async (_system, input) => {
                reads.push('模拟判断 ' + owner)
                return JSON.parse(input).时刻.length === 2 ? correction : judgment(risk)
              }
            : undefined,
        () => now,
        lookup,
      ),
    ),
  )
  console.log(JSON.stringify([...reads, ...messages.filter(Boolean)]))
} finally {
  await pool.end()
}
