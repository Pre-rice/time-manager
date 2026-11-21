import type { AgentTask, AgentDevice } from '@tm/shared/contracts'
import { FileIcon, fileSize } from './AssistantEnvironment.js'
import styles from '../../pages/AssistantPage.module.css'

export function AssistantFiles({
  task,
  devices,
  busy,
  onPermission,
}: {
  task: AgentTask
  devices: AgentDevice[]
  busy: boolean
  onPermission: (task: AgentTask, id: string, allow: boolean) => Promise<boolean>
}) {
  const submissionFiles = new Set(
    task.schoolSubmissions?.flatMap((submission) =>
      submission.files.map((file) => file.artifactId),
    ),
  )
  const artifacts = task.artifacts?.filter((artifact) => !submissionFiles.has(artifact.id)) ?? []
  return (
    <>
      {task.permissions
        ?.filter((permission) => permission.status === 'pending')
        .map((permission) => (
          <section className={styles.permission} aria-label="本次操作授权" key={permission.id}>
            <h3>需要你的授权</h3>
            <dl>
              <dt>动作</dt>
              <dd>{permission.operation.type === 'run_command' ? '运行命令' : '写入文件'}</dd>
              <dt>设备</dt>
              <dd>
                {devices.find((device) => device.id === permission.deviceId)?.name ??
                  permission.deviceId}
              </dd>
              <dt>目录</dt>
              <dd>{permission.workspace}</dd>
              <dt>范围</dt>
              <dd>
                {permission.scope.startsWith('command:')
                  ? permission.scope === 'command:full-access'
                    ? '仅本条命令 · 完整访问'
                    : '仅本条命令 · 原工作区权限'
                  : permission.scope}
              </dd>
            </dl>
            <p>{permission.reason}</p>
            <details>
              <summary>操作内容</summary>
              <pre>
                {permission.operation.type === 'run_command'
                  ? permission.operation.command
                  : JSON.stringify(permission.operation, null, 2)}
              </pre>
            </details>
            <div className={styles.permissionActions}>
              <button
                className="btn-plain"
                type="button"
                disabled={busy || task.superseded || task.status !== 'running'}
                onClick={() => void onPermission(task, permission.id, false)}
              >
                拒绝
              </button>
              <button
                className="btn-primary"
                type="button"
                disabled={busy || task.superseded || task.status !== 'running'}
                onClick={() => void onPermission(task, permission.id, true)}
              >
                仅允许本次
              </button>
            </div>
          </section>
        ))}
      {!!artifacts.length && (
        <div className={styles.deliverables} aria-label="本轮成果">
          {artifacts.map((artifact) => (
            <div key={artifact.id} className={styles.downloadRow}>
              <FileIcon />
              <span className={styles.fileInfo}>
                {artifact.name}
                <span className={styles.fileMeta}>
                  {artifact.version && `第 ${artifact.version} 版 · `}
                  {fileSize(artifact.size)}
                </span>
              </span>
              {artifact.downloadUrl && (
                <a href={artifact.downloadUrl} download>
                  下载
                </a>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  )
}
