import { checkpoint } from './checkpoint'
import { wake } from '../../src/agent-core/durable'

// 在新进程里只有数据库和当前时间。不得把原来的账号、定时器或消息内容传给工作进程。
const { pool, store } = checkpoint(process.argv[2]!)
const now = Number(process.argv[3])
try {
  const owners = await store.due(now)
  const messages = await Promise.all(owners.map((owner) => wake(store, owner, now)))
  console.log(JSON.stringify(messages.filter(Boolean)))
} finally {
  await pool.end()
}
