import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { registerRequestSchema } from '@tm/shared/contracts'
import { createDb } from '../src/db/client.js'
import { ValidationError } from '../src/lib/errors.js'
import { createUser } from '../src/services/auth.js'

async function main() {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('请在当前终端设置目标数据库的 DATABASE_URL')
  const driver = process.env.DATABASE_DRIVER
  if (driver !== undefined && driver !== 'postgres' && driver !== 'neon') {
    throw new Error('DATABASE_DRIVER 必须为 neon 或 postgres')
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在交互式终端运行')
  console.log('目标数据库主机', new URL(url).hostname)

  let hideInput = false
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (hideInput) done()
      else process.stdout.write(chunk, done)
    },
  })
  const input = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 })
  async function askPassword(prompt: string) {
    process.stdout.write(prompt)
    hideInput = true
    try {
      return await input.question('')
    } finally {
      hideInput = false
      process.stdout.write('\n')
    }
  }

  try {
    const username = await input.question('用户名：')
    const password = await askPassword('密码：')
    if (password !== (await askPassword('确认密码：'))) throw new Error('两次输入的密码不一致')
    const parsed = registerRequestSchema.safeParse({ username, password })
    if (!parsed.success)
      throw new Error(parsed.error.issues.map((issue) => issue.message).join('；'))
    const user = await createUser(
      createDb(url, driver),
      parsed.data.username,
      parsed.data.password,
    ).catch((cause: unknown) => {
      if (cause instanceof ValidationError) throw cause
      throw new Error('数据库写入失败，请检查连接与迁移状态')
    })
    console.log('账号已创建', user.username)
  } finally {
    input.close()
  }
}

main().catch((cause: unknown) => {
  console.error(cause instanceof Error ? cause.message : '建号失败')
  process.exitCode = 1
})
