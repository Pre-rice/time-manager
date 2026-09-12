import { View } from 'react-native'
import type { TaskRow } from '@tm/shared/contracts'
import { useTheme } from '../../theme/useTheme.js'
import { AppText, Tap } from '../../components/primitives.js'
import { businessDateOf, clockOf } from '../../data/time.js'

/**
 * 一条待办。
 *
 * ## 用户决定 C1 的落地方式
 * **勾选完成后条目仍在原地显示（划掉的状态），等下次切回这个页面时才消失。**
 *
 * 所以这个组件**不做「完成后自己隐藏」**：
 *   - `justCompleted` 为 `true` → 画勾 + **划掉标题**，但条目还在
 *   - 真正的过滤由**页面重新进入时**的 `open` 列表决定（`tasks.refresh()` 之后）
 *
 * 为什么不能靠「本地短暂延迟后从列表移除」：那正是被否掉的
 * 「停留 4 秒自动淡出」的变体，用户会来不及看清自己勾了什么。
 *
 * ## 重要标记为什么用「长按设置」而不是放进表单
 * `docs/视图与交互设计.md` §4.2：**表单越短，添加越快**。
 * 重要标记在列表里长按/右键设 —— 移动端这里用长按。
 */
export interface TaskRowItemProps {
  task: TaskRow
  /** 业务日期「今天」，用于 DDL 的相对说法与逾期判定 */
  today: string
  /** 刚刚（本次进入页面期间）被勾选的 —— 画勾并划掉，但不移除 */
  justCompleted: boolean
  onToggleDone: (task: TaskRow) => void
  /** 长按切换重要标记 */
  onToggleImportant?: (task: TaskRow) => void
  /** 显示 DDL 那一行（待办页四段里空间够，都显示） */
  showDeadline?: boolean
}

export function TaskRowItem({
  task,
  today,
  justCompleted,
  onToggleDone,
  onToggleImportant,
  showDeadline = true,
}: TaskRowItemProps) {
  const theme = useTheme()

  const isDone = task.status === 'done' || justCompleted
  const deadlineDate = task.deadline === null ? null : businessDateOf(new Date(task.deadline))

  /**
   * DDL 的说法与「逾期」判定。
   * 「逾期」是比较**业务日期**，不是比较时刻 —— 今天 23:00 的 DDL
   * 在今晚 20:00 不该显示「逾期」。
   */
  const overdue =
    !isDone && deadlineDate !== null && deadlineDate < today
  const dueToday = !isDone && deadlineDate !== null && deadlineDate === today

  const deadlineTone = overdue
    ? theme.colors.warning
    : dueToday
      ? theme.colors.text
      : theme.colors.textMuted

  const deadlineText = ((): string | null => {
    if (task.deadline === null) return null
    const clock = clockOf(new Date(task.deadline))
    if (deadlineDate === today) return `今天 ${clock}`
    if (overdue) {
      const days = Math.round(
        (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${deadlineDate ?? today}T00:00:00Z`)) /
          86_400_000,
      )
      return `逾期 ${String(days)} 天`
    }
    if (deadlineDate !== null) {
      const [y, m, d] = deadlineDate.split('-')
      void y
      return `${String(Number(m))} 月 ${String(Number(d))} 日`
    }
    return null
  })()

  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: theme.space.md,
        paddingVertical: theme.space.sm,
      }}
    >
      {/* 勾选圈 */}
      <Tap
        onPress={() => onToggleDone(task)}
        accessibilityLabel={isDone ? `取消完成：${task.title}` : `标记完成：${task.title}`}
      >
        <View
          style={{
            width: 22,
            height: 22,
            borderRadius: 999,
            borderWidth: 1.5,
            borderColor: isDone ? theme.colors.success : theme.colors.hairline,
            backgroundColor: isDone ? theme.colors.success : undefined,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {isDone && (
            <AppText variant="micro" color={theme.colors.onAccent}>
              ✓
            </AppText>
          )}
        </View>
      </Tap>

      <Tap
        onPress={() => onToggleDone(task)}
        onLongPress={
          onToggleImportant === undefined ? undefined : () => onToggleImportant(task)
        }
        style={{ flex: 1 }}
      >
        <View style={{ gap: 1 }}>
          <AppText
            variant="body"
            numberOfLines={2}
            muted={isDone}
            style={isDone ? { textDecorationLine: 'line-through' } : undefined}
          >
            {task.isImportant ? '★ ' : ''}
            {task.title}
          </AppText>

          {showDeadline && deadlineText !== null && (
            <AppText variant="caption" color={isDone ? theme.colors.textMuted : deadlineTone} numeric>
              {deadlineText}
              {task.status === 'in_progress' ? ' · 进行中' : ''}
            </AppText>
          )}
          {showDeadline && deadlineText === null && (
            <AppText variant="caption" muted>
              没有截止时间
            </AppText>
          )}
        </View>
      </Tap>
    </View>
  )
}

/** 供页面判断「这条属于哪一段」—— 分段规则集中在这里，不在页面里散着写 */
export type TaskSegment = 'overdue' | 'today' | 'week' | 'undated' | 'done'

export function segmentOf(task: TaskRow, today: string): TaskSegment {
  if (task.status === 'done' || task.status === 'cancelled') return 'done'
  if (task.deadline === null) return 'undated'

  const date = businessDateOf(new Date(task.deadline))
  if (date < today) return 'overdue'
  if (date === today) return 'today'

  const diffDays = Math.round(
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000,
  )
  return diffDays <= 7 ? 'week' : 'undated'
}

export const SEGMENT_LABELS: Record<TaskSegment, string> = {
  overdue: '已逾期',
  today: '今天到期',
  week: '7 天内',
  undated: '随时可做',
  done: '已完成',
}
