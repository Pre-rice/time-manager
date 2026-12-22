import { checkpoint } from './checkpoint'
import { resumeContacts, resume, wake } from '../../src/agent-core/durable'
import { work } from '../../src/agent-core/worker'
import { accept } from './direct'
import { correction as contactChange, later } from './recovery'
import { response } from './evidence'
import { risk, judgment, correction } from './attribution'
import { cameraChoice, release, releaseInfo } from './preparation'
import type { Ask } from '../../src/agent-core/agreements'
import type { Query } from '../../src/agent-core/evidence'

// 在新进程里只有数据库和当前时间。不得把原来的账号、定时器或消息内容传给工作进程。
const { pool, store } = checkpoint(process.argv[2]!)
const now = Number(process.argv[3])
try {
  if (process.argv[4] === 'contacts') {
    for (const owner of await store.pending()) {
      await resumeContacts(store, owner, now, async (_, i) => {
        const input = JSON.parse(i)
        if (input.本人这次说 !== later || input.提交提醒.length !== 2)
          throw new Error('只应恢复后到消息的两份提醒')
        return contactChange
      })
    }
  }
  if (process.argv[4] === 'resume') {
    for (const owner of await store.pending()) {
      await resume(store, owner, now, async (_system, input) => {
        if (JSON.parse(input).本人这次说 !== '刚交了') throw new Error('恢复的原话与样例不符')
        return { date: false, scope: 'current', follow: { kind: 'report', status: 'submitted' } }
      })
    }
  }
  const owners = await store.due(now, process.argv[4] === 'work' ? 'work' : 'wake')
  const reads: string[] = []
  const lookup = async (q: Query) => {
    reads.push('模拟读取 ' + q.owner)
    return response(q, now)
  }
  function model(owner: string): Ask | undefined {
    switch (process.argv[4]) {
      case 'overview':
        return async () => {
          reads.push('模拟回顾 ' + owner)
          return { picks: [1], reason: '保留开始的机会' }
        }
      case 'signal':
        return async (_system, input) => {
          reads.push('模拟判断 ' + owner)
          return JSON.parse(input).时刻.length === 2 ? correction : judgment(risk)
        }
      case 'prepare':
        return cameraChoice
      default:
        return
    }
  }
  const messages = await Promise.all(
    owners.map((owner) =>
      process.argv[4] === 'work'
        ? work(store, owner, now, async (_, i) => {
            const input = JSON.parse(i)
            if (input.提交提醒 && input.本人这次说 === later) {
              reads.push('恢复提醒核对 ' + owner)
              return contactChange
            }
            reads.push('恢复询问 ' + owner)
            return accept
          })
        : wake(
            store,
            owner,
            now,
            model(owner),
            () => now,
            lookup,
            process.argv[4] === 'prepare'
              ? async (q) => {
                  reads.push('模拟查阅 ' + q.owner)
                  return now < release
                    ? { ...q, kind: 'pending', availableAt: release }
                    : releaseInfo(q)
                }
              : undefined,
          ),
    ),
  )
  const contacts = messages.flatMap((m) =>
    typeof m === 'string' ? [m] : m?.kind === 'contact' ? [m.text] : [],
  )
  console.log(JSON.stringify([...reads, ...contacts]))
} finally {
  await pool.end()
}
