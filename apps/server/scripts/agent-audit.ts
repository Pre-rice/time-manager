import { receiveByResponsibility, receiveTogether } from '../src/agent-core/durable'
import {
  daysPlan,
  daysTrace,
  deliveryTrials,
  scoreDelivery,
} from '../tests/agent-core/deliveryAudit'

console.log('开发回放 · 固定判断 · 合成来源 · 观察后台返回和查阅调用，未验证渠道送达')
function show(name: string, result: ReturnType<typeof scoreDelivery>) {
  const { actual, ledger } = result
  const rate = (kind: string, rows = actual.rows) => {
    const items = rows.filter((r) => r.kind === kind && r.status !== '未走完')
    return items.length ? items.filter((r) => r.status === '按时').length + '/' + items.length : '—'
  }
  const errors = actual.rows.filter((r) => ['违反', '漏项', '迟到', '待核'].includes(r.status))
  const quiet = actual.rows.filter(
    (r) => ['静默', '撤销'].includes(r.kind) && r.status !== '未走完',
  )
  console.log(
    [
      name,
      '约定 ' + rate('约定'),
      '改期 ' + rate('改期'),
      '存档改期 ' + rate('改期', ledger.rows),
      '条件 ' + rate('条件'),
      '遵守静默或撤销 ' +
        (quiet.length ? quiet.filter((r) => r.status === '守住').length + '/' + quiet.length : '—'),
      '未走完 ' + actual.rows.filter((r) => r.status === '未走完').length,
      '重复分项 ' + actual.repeats,
      '额外或错时联系 ' + actual.extra,
      result.match ? '返回与存档相符' : '返回与存档不符',
      result.backendPassed ? '后台动作通过' : '后台动作未通过',
      ...errors.map((r) => r.name + r.status),
    ].join('  '),
  )
}
for (const [name, result] of Object.entries(await deliveryTrials())) show(name, result)
for (const variant of ['正常', '持续断服'] as const) {
  for (const send of [receiveTogether, receiveByResponsibility]) {
    const { trace, result } = await daysTrace(variant, send)
    show(
      `三天${variant}·${result.entry}（整段${result.complete ? '通过' : '未通过'}，积压 ${result.pending.length} 句）`,
      scoreDelivery(daysPlan, trace),
    )
  }
}
