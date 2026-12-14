import { compare } from '../tests/agent-core/comparison'

// 单独入口，只接收本次进程提供的评测密钥，不读应用配置和用户资料。
const key = process.env.DEEPSEEK_API_KEY
const experiment = process.argv[3] ?? 'original'
if (
  experiment !== 'original' &&
  experiment !== 'evidence' &&
  experiment !== 'transfer' &&
  experiment !== 'continuity' &&
  experiment !== 'research' &&
  experiment !== 'audit'
) {
  console.error('实验组必须为 original、evidence、transfer、continuity、research 或 audit')
  process.exitCode = 1
} else if (!key || process.argv[2] !== '--live') {
  console.error('未启用真实评测。需显式传入 --live 并提供 DEEPSEEK_API_KEY，最多 14 次付费请求。')
  process.exitCode = 1
} else {
  try {
    await compare(key, fetch, (row) => console.log(JSON.stringify(row)), experiment)
  } catch (error) {
    // 服务商异常可能带请求头，不打印整个异常对象。
    console.error('评测中断，后续请求已停止。', error instanceof Error ? error.name : '未知错误')
    process.exitCode = 1
  }
}
