import type { AgentTask, AgentSchoolSubmission } from '@tm/shared/contracts'
import { useRuntime } from '../../app/runtime.js'
import { FormError } from '../Dialog.js'
import { fileSize } from './AssistantEnvironment.js'
import styles from '../../pages/AssistantPage.module.css'

const status: Record<AgentSchoolSubmission['status'], string> = {
  draft: '待确认',
  approved: '已批准，等待上传',
  preparing: '正在核验',
  uploading: '正在上传',
  uploaded: '文件已上传',
  submitting: '正在提交',
  unknown: '提交结果待核验',
  submitted: '已提交',
  failed: '提交失败',
  stopped: '已取消提交',
  invalidated: '旧批准已失效',
}

export function AssistantSchoolSubmission({
  task,
  busy,
  onAction,
  error,
}: {
  task: AgentTask
  busy: boolean
  onAction: (
    task: AgentTask,
    submission: AgentSchoolSubmission,
    action: 'approve' | 'stop' | 'reconcile',
  ) => Promise<boolean>
  error: string | null
}) {
  const { clock } = useRuntime()
  return task.schoolSubmissions?.map((submission) => {
    const receipt = submission.verifiedReceipt
    const ready = submission.status === 'draft' && !task.superseded && task.status !== 'running'
    return (
      <section className={styles.automation} aria-label="学校提交" key={submission.id}>
        <div className={styles.automationHeading}>
          <h3>提交作业</h3>
          <span role="status">{status[submission.status]}</span>
        </div>
        <dl className={styles.automationFacts}>
          <dt>课程／作业</dt>
          <dd>{submission.title}</dd>
          <dt>要求版本</dt>
          <dd>
            {clock.businessDate(new Date(submission.inputSnapshot.teacherUpdatedAt))}{' '}
            {clock.formatTime(new Date(submission.inputSnapshot.teacherUpdatedAt))} 更新
          </dd>
          <dt>提交方式</dt>
          <dd>{submission.resubmit ? '重交' : '首次提交'} · 上传文件</dd>
        </dl>
        {submission.files.map((file) => {
          const artifact =
            task.artifacts?.find((item) => item.id === file.artifactId) ??
            task.messages
              .flatMap((message) => message.attachments ?? [])
              .find((item) => item.id === file.artifactId)
          return (
            <div className={styles.schoolFile} key={file.artifactId}>
              <div className={styles.fileInfo}>
                {file.name}
                <span className={styles.fileMeta}>
                  {fileSize(file.size)}
                  {artifact?.version ? ` · 版本 ${artifact.version}` : ''}
                </span>
                <span className={styles.schoolHash}>SHA-256 · {file.sha256}</span>
              </div>
              {artifact?.downloadUrl && (
                <a href={artifact.downloadUrl} download>
                  下载
                </a>
              )}
            </div>
          )
        })}
        {submission.error && <p className={styles.automationReason}>{submission.error}</p>}
        {receipt && (
          <details className={styles.schoolReceipt}>
            <summary>查看学校回执</summary>
            <dl className={styles.automationFacts}>
              <dt>核验状态</dt>
              <dd>
                {submission.status === 'submitted'
                  ? '学校回执与回读一致'
                  : '仅学校回查事实，原始提交结果仍待核验'}
              </dd>
              <dt>提交次数</dt>
              <dd>{receipt.attempt === null ? '学校未提供' : `第 ${receipt.attempt} 次`}</dd>
              <dt>提交时间</dt>
              <dd>
                {receipt.submittedAt
                  ? `${clock.businessDate(new Date(receipt.submittedAt))} ${clock.formatTime(new Date(receipt.submittedAt))}`
                  : '尚无提交时间'}
              </dd>
              <dt>文件</dt>
              <dd>{receipt.files.map((file) => file.name).join('、') || '无文件'}</dd>
            </dl>
          </details>
        )}
        <div className={styles.permissionActions}>
          {ready && (
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              onClick={() => void onAction(task, submission, 'approve')}
            >
              提交这份作业
            </button>
          )}
          {submission.status === 'draft' && (
            <button
              type="button"
              className="btn-plain"
              disabled={busy}
              onClick={() => void onAction(task, submission, 'stop')}
            >
              取消提交
            </button>
          )}
          {submission.status === 'unknown' && (
            <button
              type="button"
              className="btn-plain"
              disabled={busy}
              onClick={() => void onAction(task, submission, 'reconcile')}
            >
              回查学校状态
            </button>
          )}
          <a href={submission.inputSnapshot.sourceUrl} target="_blank" rel="noreferrer">
            打开学校作业 ↗
          </a>
        </div>
        <FormError message={error} />
      </section>
    )
  })
}
