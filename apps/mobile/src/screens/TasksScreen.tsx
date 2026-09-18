import { useMemo, useState } from 'react'
import { ScrollView, TextInput, View } from 'react-native'
import type { TaskRow } from '@tm/shared/contracts'
import { useTheme } from '../theme/useTheme.js'
import { AppText, Banner, Card, Divider, Tap } from '../components/primitives.js'
import { useTasks, mutations } from '../data/hooks.js'
import { useSession } from '../data/session.js'
import { SEGMENT_LABELS, segmentOf, type TaskSegment } from '../data/task-status.js'
import { TaskRowItem } from './tasks/TaskRowItem.js'

/**
 * 待办页 —— 一条时间顺序列表，分四段
 * （`docs/视图与交互设计.md` §1.2、A5 用户已定：**一条列表分段，不做两个页签**）：
 *
 *   **已逾期 → 今天到期 → 7 天内 → 随时可做**（无 DDL）
 *
 * 后面的「已完成」是**折叠区**（D2 用户已定：目标/待办完成的不删，要有记录）。
 * 折叠而不是删掉，是因为「这条为什么没进我的列表」要可回溯。
 *
 * ## 添加一条待办（§4.2，默认路径最少操作）
 * ```
 * ① 只敲标题就能存（默认不设 DDL）—— 这是默认路径
 * ② 要 DDL 就另填
 * ③ 重要标记在列表里长按设（**不放进表单**：表单越短，添加越快）
 * ```
 * 所以这里的输入框**只有一个**，回车即存。
 */
export function TasksScreen() {
  const theme = useTheme()
  const session = useSession()
  const tasks = useTasks()

  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [showDone, setShowDone] = useState(false)
  const [completedNow, setCompletedNow] = useState<ReadonlySet<string>>(new Set())

  const segments = useMemo(() => {
    const open = tasks.data?.open ?? []
    const buckets: Record<Exclude<TaskSegment, 'done'>, TaskRow[]> = {
      overdue: [],
      today: [],
      week: [],
      undated: [],
    }
    for (const task of open) {
      const segment = segmentOf(task, session.today)
      if (segment === 'done') continue
      buckets[segment].push(task)
    }
    // 有 DDL 的三段内部按截止时间升序；「随时可做」保持原顺序（stable sort）
    for (const key of ['overdue', 'today', 'week'] as const) {
      buckets[key].sort((a, b) => (a.deadline ?? '').localeCompare(b.deadline ?? ''))
    }
    return buckets
  }, [tasks.data, session.today])

  const doneTasks = tasks.data?.done ?? []

  /** 只敲标题就能存 —— 这是默认路径（§4.2 ①） */
  const addTask = async (): Promise<void> => {
    const title = draft.trim()
    if (title.length === 0) return
    setSaving(true)
    setNotice(null)
    try {
      await mutations.createTask({ title })
      setDraft('')
      await tasks.refresh()
    } catch (cause) {
      // 失败必须可见，且**保留输入内容**（不让用户重敲一遍）
      setNotice(`添加失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setSaving(false)
    }
  }

  /**
   * 勾选完成 —— **用户决定 C1**：不立即消失，等下次切回这个页面才消失。
   *
   * 所以这里只记一个「本次进入期间勾过的」集合，条目不从列表移除；
   * 真正的过滤发生在 `tasks.refresh()` 之后的下一次进入。
   */
  const completeTask = async (task: TaskRow): Promise<void> => {
    setCompletedNow((prev) => new Set(prev).add(task.id))
    try {
      await mutations.updateTask(task.id, { status: 'done', clientUpdatedAt: task.updatedAt })
    } catch (cause) {
      setCompletedNow((prev) => {
        const next = new Set(prev)
        next.delete(task.id)
        return next
      })
      setNotice(`标记完成失败：${cause instanceof Error ? cause.message : String(cause)}`)
      return
    }
    await tasks.refresh()
  }

  /** 重新打开一条已完成的（勾错了） */
  const reopenTask = async (task: TaskRow): Promise<void> => {
    try {
      await mutations.updateTask(task.id, { status: 'todo', clientUpdatedAt: task.updatedAt })
      await tasks.refresh()
    } catch (cause) {
      setNotice(`恢复失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  const markImportant = async (task: TaskRow): Promise<void> => {
    try {
      await mutations.updateTask(task.id, {
        isImportant: !task.isImportant,
        clientUpdatedAt: task.updatedAt,
      })
      await tasks.refresh()
    } catch (cause) {
      setNotice(`改重要性失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  const totalOpen = Object.values(segments).reduce((sum, list) => sum + list.length, 0)

  return (
    <View style={{ flex: 1 }}>
      {/* 添加框 —— 只敲标题就能存 */}
      <View style={{ padding: theme.space.lg, paddingBottom: theme.space.sm }}>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: theme.space.sm,
            backgroundColor: theme.colors.surface,
            borderRadius: theme.radius.card,
            paddingHorizontal: theme.space.lg,
            paddingVertical: theme.space.md,
          }}
        >
          <TextInput
            value={draft}
            onChangeText={setDraft}
            placeholder="加一条待办，回车即存"
            placeholderTextColor={theme.colors.textMuted}
            onSubmitEditing={() => void addTask()}
            returnKeyType="done"
            editable={!saving}
            style={{ flex: 1, fontSize: theme.font.body, color: theme.colors.text, padding: 0 }}
          />
          {draft.trim().length > 0 && (
            <Tap onPress={() => void addTask()} disabled={saving} accessibilityLabel="保存待办">
              <AppText variant="body" color={theme.colors.accent} weight="medium">
                {saving ? '保存中' : '保存'}
              </AppText>
            </Tap>
          )}
        </View>
        <AppText variant="micro" muted style={{ marginTop: theme.space.xs }}>
          默认不设截止时间。长按条目可标记重要。
        </AppText>
      </View>

      <View style={{ paddingHorizontal: theme.space.lg, gap: theme.space.xs }}>
        {notice !== null && <Banner tone="danger">{notice}</Banner>}
        {tasks.loadError !== null && <Banner tone="danger">待办读取失败：{tasks.loadError}</Banner>}
        {tasks.refreshError !== null && (
          <Banner tone="warning">更新失败，以下可能不是最新：{tasks.refreshError}</Banner>
        )}
      </View>

      <ScrollView
        contentContainerStyle={{
          paddingHorizontal: theme.space.lg,
          paddingBottom: theme.space.xxl,
          gap: theme.space.md,
        }}
      >
        {tasks.data === null && tasks.loading && (
          <AppText variant="body" muted style={{ paddingVertical: theme.space.xl }}>
            正在读取待办…
          </AppText>
        )}

        {tasks.data !== null && totalOpen === 0 && (
          <Card style={{ alignItems: 'center', paddingVertical: theme.space.xxl }}>
            <AppText variant="body" muted>
              没有未完成的待办
            </AppText>
            <AppText variant="caption" muted style={{ marginTop: theme.space.xs }}>
              上面输入框里敲一条就行
            </AppText>
          </Card>
        )}

        {(['overdue', 'today', 'week', 'undated'] as const).map((segment) => {
          const list = segments[segment]
          if (list.length === 0) return null
          return (
            <Card key={segment}>
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'baseline',
                  justifyContent: 'space-between',
                  marginBottom: theme.space.xs,
                }}
              >
                <AppText
                  variant="caption"
                  weight="medium"
                  /* 逾期用**暖色**而不是错误红：逾期是需要处理，不是出错了 */
                  color={segment === 'overdue' ? theme.colors.warning : theme.colors.textMuted}
                >
                  {SEGMENT_LABELS[segment]}
                </AppText>
                <AppText variant="micro" muted numeric>
                  {list.length}
                </AppText>
              </View>

              {list.map((task) => (
                <TaskRowItem
                  key={task.id}
                  task={task}
                  today={session.today}
                  justCompleted={completedNow.has(task.id)}
                  onToggleDone={(t) => void completeTask(t)}
                  onToggleImportant={(t) => void markImportant(t)}
                />
              ))}
            </Card>
          )
        })}

        {/* 已完成折叠区 */}
        {doneTasks.length > 0 && (
          <Card>
            <Tap onPress={() => setShowDone((prev) => !prev)}>
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <AppText variant="caption" weight="medium" muted>
                  已完成 · {doneTasks.length} 条
                </AppText>
                <AppText variant="caption" muted>
                  {showDone ? '收起' : '展开'}
                </AppText>
              </View>
            </Tap>

            {showDone && (
              <>
                <Divider style={{ marginVertical: theme.space.sm }} />
                {doneTasks.map((task) => (
                  <TaskRowItem
                    key={task.id}
                    task={task}
                    today={session.today}
                    justCompleted
                    onToggleDone={(t) => void reopenTask(t)}
                  />
                ))}
              </>
            )}
          </Card>
        )}
      </ScrollView>
    </View>
  )
}
