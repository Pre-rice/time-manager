import { useState } from 'react'
import type { LoadState, SyncSummary } from '../data/query/types.js'
import type { Clock } from '../domain/time.js'
import { formatRelative } from '../domain/time.js'
import styles from './SyncStatusLine.module.css'

/**
 * 「上次同步 + 同步按钮」那一行。
 *
 * 两处用户明确要求：
 *   1. **同步按钮就摆在这行显示的旁边**（`docs/视图与交互设计.md` §五 C7 的补充）
 *   2. 客户端**必须**能回答三个问题：数据是什么时候的 / 上次同步成功了吗 / 失败原因是什么
 *      （`docs/drafts/数据一致性与任务可靠性设计.md` §3.4）
 *
 * 所以这一行不是装饰：它是「抓取连续失败一周而无人察觉」的唯一防线。
 * 允许它折叠，不允许它不存在。
 */

export interface SyncStatusLineProps {
  state: LoadState<SyncSummary>
  clock: Clock
  onSync: () => void
  syncing: boolean
  onRetryLoad: () => void
}

export function SyncStatusLine({
  state,
  clock,
  onSync,
  syncing,
  onRetryLoad,
}: SyncStatusLineProps) {
  const [expanded, setExpanded] = useState(false)

  if (state.kind === 'loading') {
    return <p className={styles.line}>正在读取同步状态…</p>
  }

  if (state.kind === 'failed' || state.kind === 'contract-violation') {
    // 连同步状态都取不到，是必须如实说的事 —— 不能悄悄不显示这一行
    return (
      <div className={styles.line}>
        <span className="danger-text">
          同步状态读取失败：
          {state.kind === 'failed'
            ? state.error.raw
            : `响应与客户端契约不一致（客户端可能版本过旧）：${state.message}`}
        </span>
        <button type="button" className="btn-plain" onClick={onRetryLoad}>
          重试
        </button>
      </div>
    )
  }

  const { lastRun, failures, running } = state.data
  const statusText = describeRun(lastRun, clock)

  return (
    <div className={styles.wrapper}>
      <div className={styles.line}>
        <SyncDot status={lastRun?.status ?? null} running={running} />
        <span className={styles.text}>{statusText}</span>

        {state.error !== null && (
          <span className={styles.staleHint}>（同步状态刷新失败：{state.error.raw}）</span>
        )}

        {/* 用户明确要求：按钮就在这行显示的旁边 */}
        <button
          type="button"
          className="btn-quiet"
          onClick={onSync}
          disabled={syncing || running}
          title={running ? '已有一次同步正在进行' : '立即同步课表、考试与 eLearning 作业'}
        >
          {syncing ? '同步中…' : running ? '正在同步' : '同步'}
        </button>

        {failures.length > 0 && (
          <button
            type="button"
            className="btn-plain"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起' : `${String(failures.length)} 条失败条目`}
          </button>
        )}
      </div>

      {lastRun !== null && lastRun.errorSummary !== null && (
        <p className={styles.line}>
          <span className="danger-text">{lastRun.errorSummary}</span>
        </p>
      )}

      {expanded && failures.length > 0 && <FailureList failures={failures} clock={clock} />}
    </div>
  )
}

function SyncDot({ status, running }: { status: string | null; running: boolean }) {
  const tone = running ? 'running' : (status ?? 'none')
  return <span className={`${styles.dot} ${styles[tone] ?? ''}`} aria-hidden="true" />
}

/** 把一次运行翻译成一句人话。**部分失败绝不说成成功** */
function describeRun(run: SyncSummary['lastRun'], clock: Clock): string {
  if (run === null) return '从未同步过'

  const when = formatRelative(new Date(run.finishedAt ?? run.startedAt))
  const at = clock.formatDate(new Date(run.finishedAt ?? run.startedAt))

  switch (run.status) {
    case 'running':
      return `正在同步（${formatRelative(new Date(run.startedAt))}开始）`
    case 'success':
      return `${when}同步成功（${at}）`
    case 'partial':
      // 「部分失败」必须说出来，不能只说「完成」
      return `${when}同步完成，但有失败条目（${at}）`
    case 'failed':
      return `${when}同步失败（${at}）`
    case 'skipped':
      return `${when}同步被跳过（${at}）`
    default:
      return `${when}同步状态未知（${at}）`
  }
}

function FailureList({ failures, clock }: { failures: SyncSummary['failures']; clock: Clock }) {
  return (
    <ul className={styles.failures}>
      {failures.map((failure) => (
        <li key={failure.id} className={styles.failure}>
          <div className={styles.failureHead}>
            <span className={styles.stage}>{STAGE_LABEL[failure.stage] ?? failure.stage}</span>
            <span className={styles.source}>{SOURCE_LABEL[failure.source] ?? failure.source}</span>
            {failure.itemRef !== null && <span className={styles.itemRef}>{failure.itemRef}</span>}
            <span className="muted">{clock.formatDate(new Date(failure.createdAt))}</span>
          </div>

          <p className={styles.failureMessage}>{failure.message}</p>

          {failure.expected !== null && (
            <p className={styles.failureField}>
              <span className={styles.fieldLabel}>期望</span>
              {failure.expected}
            </p>
          )}

          {failure.actual !== null && (
            <div className={styles.failureField}>
              <span className={styles.fieldLabel}>实际内容</span>
              {failure.actualFullLength !== null && (
                // 截断**必须**显式标注，不许看起来像完整内容（§1.4）
                <span className={styles.truncated}>
                  已截断，原始长度 {failure.actualFullLength} 字节
                </span>
              )}
              <pre className={styles.actual}>{failure.actual}</pre>
            </div>
          )}
        </li>
      ))}
    </ul>
  )
}

const STAGE_LABEL: Record<string, string> = {
  fetch: '取数据',
  auth: '认证',
  parse: '解析',
  validate: '校验',
  ai_generate: 'AI 生成',
}

const SOURCE_LABEL: Record<string, string> = {
  fudan_course: '课表',
  fudan_exam: '考试安排',
  fudan_elearning: 'eLearning',
  ai_extract: 'AI 提取',
  feishu: '飞书',
}
