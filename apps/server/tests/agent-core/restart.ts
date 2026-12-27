import { checkpoint } from './checkpoint'
import { resumeContacts, resume, wake } from '../../src/agent-core/durable'
import { work, serviceReady } from '../../src/agent-core/worker'
import { runWorker } from '../../src/agent-core/scanner'
import { pollOutages } from '../../src/agent-core/continuous'
import { accept } from './direct'
import { correction as contactChange, later } from './recovery'
import { response } from './evidence'
import { risk, judgment, correction } from './attribution'
import { cameraChoice, release, releaseInfo } from './preparation'
import type { Ask } from '../../src/agent-core/agreements'
import type { Query } from '../../src/agent-core/evidence'

// 在新进程里只有数据库和当前时间。不得把原来的账号、定时器或消息内容传给工作进程。
const { pool, store, status, delivery } = checkpoint(process.argv[2]!)
const now = Number(process.argv[3])
const mode = process.argv[4]!
const reliable = ['exitQueued', 'exitReceived', 'exitConfirmed', 'reliable'].includes(mode)
async function scan() {
  const events: string[] = []
  const errors: unknown[] = []
  if (process.argv[4] === 'exitAfterSave') {
    const save = store.save
    store.save = async (owner, revision, book) => {
      const saved = await save(owner, revision, book)
      if (saved && book.state.contacts.some((c) => c.alert)) process.exit(0)
      return saved
    }
  }
  const channel = delivery(() => now)
  // 模拟写入已经提交，但调用方连返回值也没拿到就消失。
  if (reliable) {
    const { enqueue, accept, finish } = channel
    channel.enqueue = async (...args) => {
      const saved = await enqueue(...args)
      if (saved && mode === 'exitQueued') process.exit(0)
      return saved
    }
    channel.accept = async (...args) => {
      const accepted = await accept(...args)
      if (accepted && mode === 'exitReceived') process.exit(0)
      return accepted
    }
    channel.finish = async (...args) => {
      const saved = await finish(...args)
      if (saved && mode === 'exitConfirmed') process.exit(0)
      return saved
    }
  }
  await runWorker(store, {
    ...(reliable && { delivery: channel }),
    clock: () => now,
    next: async () => false,
    concurrency: 2,
    services: (owner) => ({
      ask: async (_, i) => {
        if (JSON.parse(i).本人这次说 !== '插画练习先放一放。') throw Error('错误的恢复任务')
        // 此时已经扣除请求额度，直接结束子进程，不交回判断。
        if (process.argv[4] === 'exit') process.exit(0)
        events.push('判断 ' + owner)
        return { scope: 'other', date: false, follow: { kind: 'none' } }
      },
    }),
    result: (r) => events.push(r.kind + ' ' + r.owner),
    failed: (_, e) => errors.push(e),
  })
  if (errors.length) throw errors[0]
  console.log(JSON.stringify(events))
}

async function replay() {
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
      case 'exitInvitation':
        return async (_, input) => {
          if (!JSON.parse(input).选项[0].动作.includes('毕业短片')) throw Error('不是预期的邀请')
          process.exit(0)
        }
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
}

try {
  if (process.argv[4] === 'monitor') {
    const events: string[] = []
    await pollOutages(store, {
      concurrency: 2,
      timeoutMs: 3000,
      status,
      clock: () => now,
      notify: () => events.push('登记'),
      failed: (_, error) => {
        throw error
      },
    })
    console.log(JSON.stringify(events))
  } else if (process.argv[4] === 'ready') {
    for (const owner of await store.pending()) {
      if (await serviceReady(store, owner, 'flash', 1, now))
        await pool.query("select pg_notify($1, '')", [process.argv[2]])
    }
    console.log('[]')
  } else if (reliable || ['scan', 'exit', 'exitAfterSave'].includes(mode)) await scan()
  else await replay()
} finally {
  await pool.end()
}
