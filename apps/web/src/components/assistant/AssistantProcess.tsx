import { useState } from 'react'
import type { AgentTask } from '@tm/shared/contracts'
import { processOf } from '../../domain/assistant.js'
import { schoolActive } from '../useAssistant.js'
import styles from '../../pages/AssistantPage.module.css'

const TOOLS: Record<string, string> = {
  get_context: '读取日期与学期',
  list_calendar_markers: '查询日历标识',
  get_school_sync_status: '查询复旦同步状态',
  list_events: '查询日程',
  get_event: '读取日程详情',
  list_tasks: '查询待办',
  sync_fudan: '同步复旦课表、考试和作业',
  get_assignment: '获取作业要求',
  read_assignment: '读取作业资料',
  download_assignment_file: '下载作业附件',
  delete_assignment_material: '删除资料副本',
  find_free_time: '计算空闲时段',
  set_event_plan: '核对安排',
  set_automation_draft: '核对自动处理规则',
  list_automations: '查询自动规则',
  read_automation: '读取自动规则',
  get_school_inventory: '读取课程作业清单',
  resolve_course_assignment_owner: '调整作业规则归属',
  prepare_school_submission: '核对学校提交草稿',
  read_conversation_history: '查阅历史对话',
  read_conversation_record: '读取对话记录',
  continue_work_item: '接续工作事项',
  use_memory_scope: '读取适用约定',
  list_memories: '查找共同记忆',
  get_memory: '读取记忆',
  read_memory_revisions: '查阅记忆修订',
  remember: '保存长期约定',
  forget_memory: '遗忘约定',
  record_work_summary: '记录事项摘要',
  local_tool: '处理本机文件',
  read_execution_output: '读取命令输出',
}

export function AssistantProcess({ task }: { task: AgentTask }) {
  const [expanded, setExpanded] = useState(false)
  if (task.source === 'feishu' && task.status === 'stopped') return null
  const rows = processOf(task)
  const running = task.status === 'running' || schoolActive(task)
  const last = rows.at(-1)
  const current = last?.end ?? last?.start
  const label = running
    ? (task.error ?? (current ? (TOOLS[current.label] ?? current.label) : '正在处理'))
    : task.status === 'stopped'
      ? '已停止'
      : ['failed', 'interrupted'].includes(task.status)
        ? '处理未完成'
        : task.status === 'verification_pending'
          ? '已保存，正在核对'
          : '已完成'
  if (!running && rows.length === 0)
    return ['stopped', 'failed', 'interrupted', 'verification_pending'].includes(task.status) ? (
      <div className={styles.process} data-agent-process>
        {label}
      </div>
    ) : null
  return (
    <div className={styles.process} data-agent-process>
      <button
        type="button"
        className={styles.processToggle}
        aria-expanded={expanded}
        aria-controls={`process-${task.id}`}
        onClick={() => setExpanded(!expanded)}
      >
        <span className={styles.chevron} data-expanded={expanded} aria-hidden="true">
          ›
        </span>
        <span role={running ? 'status' : undefined}>{label}</span>
        {running && <span className={styles.pulse} aria-hidden="true" />}
      </button>
      {expanded && (
        <div id={`process-${task.id}`} className={styles.processBody}>
          {rows.map(({ id, start, end }) => (
            <details key={id} className={styles.activity}>
              <summary>
                <span
                  className={styles.activityState}
                  data-state={
                    end?.kind === 'tool_failed' || start.kind === 'failed'
                      ? 'error'
                      : !end && start.kind === 'tool_started' && running
                        ? 'running'
                        : 'done'
                  }
                  aria-hidden="true"
                />
                {TOOLS[start.label] ?? start.label}
              </summary>
              {start.details !== undefined && (
                <pre>
                  {typeof start.details === 'string'
                    ? start.details
                    : JSON.stringify(start.details, null, 2)}
                </pre>
              )}
              {end?.details !== undefined && (
                <pre>
                  {typeof end.details === 'string'
                    ? end.details
                    : JSON.stringify(end.details, null, 2)}
                </pre>
              )}
            </details>
          ))}
          {rows.length === 0 && <span>正在处理</span>}
        </div>
      )}
    </div>
  )
}
