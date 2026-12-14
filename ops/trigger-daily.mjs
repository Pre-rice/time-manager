import { readFileSync } from 'node:fs'
import { get as getHttp } from 'node:http'
import { get as getHttps } from 'node:https'
import { join } from 'node:path'
import { checkServerIdentity } from 'node:tls'

const port = Number(process.env.PORT ?? '4182')
const secret = process.env.CRON_SECRET
const originToken = process.env.TIME_MANAGER_ORIGIN_TOKEN
const tlsDirectory = process.env.TIME_MANAGER_ORIGIN_TLS
const tlsName = process.env.TIME_MANAGER_DAILY_TLS_NAME
const schedule = process.argv[2] ?? 'daily'
if (schedule !== 'daily' && schedule !== 'elearning') throw new Error('未知学校同步任务')
const label = schedule === 'daily' ? '每日同步' : 'eLearning 同步'

if (!Number.isInteger(port) || port < 1 || port > 65_535 || !secret || secret.length < 32) {
  throw new Error(`${label}的本机端口或调度密钥配置无效`)
}

if ((originToken || tlsDirectory || tlsName) && (!originToken || !tlsDirectory || !tlsName)) {
  throw new Error(`${label}访问 HTTPS 源站时需要回源密钥、证书目录和证书名称`)
}

const request = {
  hostname: '127.0.0.1',
  port,
  path: `/api/cron/${schedule}`,
  headers: { authorization: `Bearer ${secret}` },
  signal: AbortSignal.timeout(15_000),
}

const response = await new Promise((resolve, reject) => {
  if (tlsDirectory) {
    getHttps(
      {
        ...request,
        ca: readFileSync(join(tlsDirectory, 'cert.pem')),
        checkServerIdentity: (_, certificate) => checkServerIdentity(tlsName, certificate),
        headers: { ...request.headers, 'x-tm-origin-token': originToken },
      },
      resolve,
    ).on('error', reject)
  } else {
    getHttp(request, resolve).on('error', reject)
  }
})
if (response.statusCode !== 200) {
  response.destroy()
  throw new Error(`${label}入口返回 HTTP ${response.statusCode}`)
}

response.setEncoding('utf8')
let body = ''
for await (const chunk of response) body += chunk
const result = JSON.parse(body)
if (result.scope !== 'dispatch' || result.status !== 'running' || !result.jobRunId) {
  throw new Error(`${label}入口未返回有效的派发回执`)
}
console.log(`${label}派发 ${result.alreadyRunning ? '仍在执行' : '已接受'} ${result.jobRunId}`)
