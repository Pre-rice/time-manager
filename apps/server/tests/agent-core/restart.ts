import { checkpoint } from './checkpoint'
import { resume, wake } from '../../src/agent-core/durable'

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
  const messages = await Promise.all(owners.map((owner) => wake(store, owner, now)))
  console.log(JSON.stringify(messages.filter(Boolean)))
} finally {
  await pool.end()
}
