import { useCallback, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { AppText, Tap } from './components/primitives.js'
import { useTheme } from './theme/useTheme.js'
import { timezoneNotice, useSession } from './data/session.js'
import { TodayScreen } from './screens/TodayScreen.js'
import { CalendarScreen } from './screens/CalendarScreen.js'
import { TasksScreen } from './screens/TasksScreen.js'
import { GoalsScreen } from './screens/GoalsScreen.js'
import { SettingsScreen } from './screens/SettingsScreen.js'
import { useNotificationWiring } from './notifications/wiring.js'

/**
 * 应用外壳 —— 底部 4 个标签 + 右上角头像进设置
 * （`docs/视图与交互设计.md` §1.1，手机导航）。
 *
 * ## 三个刻意的结构决定
 *
 * 1. **自绘标签栏，不引导航库。**
 *    四个平级标签、无深层栈、无返回手势需求 —— 引入 react-navigation 要带
 *    `react-native-screens` + `react-native-safe-area-context` 两个原生模块，
 *    在 Expo Go 里能跑，但为四个标签增加两层原生依赖不划算。
 *    `docs/视图与交互设计.md` §六.2 对日历库的同一判断（「引库会把视觉按回默认样式」）
 *    在这里同样成立。**代价要说清楚**：没有原生转场动画、没有深链接、
 *    没有返回栈。将来要加日程详情页的栈式导航时再引入。
 *
 * 2. **切标签时重置「刚勾选完成」的集合**（用户决定 C1 的落点）。
 *    用户决定：勾选后**不立即消失**，等**下次切回这个页面**时才消失。
 *    所以「重新进入」这件事必须被显式建模 —— 这里用**换 key 重建组件**实现：
 *    从别的标签切回来时 `TasksScreen` / `TodayScreen` 拿到新的 key，
 *    整棵子树重新挂载，`completedNow` 集合自然清空，
 *    而 `tasks.refresh()` 已经在勾选时写进了服务端 —— 于是它「自然地」不在了。
 *
 * 3. **设置不是一个标签**，走右上角（低频入口不占标签位）。
 */
type TabKey = 'today' | 'calendar' | 'tasks' | 'goals'

const TABS: { key: TabKey; label: string }[] = [
  { key: 'today', label: '今天' },
  { key: 'calendar', label: '日历' },
  { key: 'tasks', label: '待办' },
  { key: 'goals', label: '目标' },
]

export default function AppShell() {
  const theme = useTheme()
  const session = useSession()
  const [tab, setTab] = useState<TabKey>('today')
  const [showSettings, setShowSettings] = useState(false)
  const [visitCount, setVisitCount] = useState<Record<TabKey, number>>({
    today: 0,
    calendar: 0,
    tasks: 0,
    goals: 0,
  })

  // 推送接收 → 本地通知排定的接线（详见 notifications/wiring.ts）
  useNotificationWiring()

  /**
   * 切标签。**重新进入同一个标签也算一次**（这正是 C1 要的语义：
   * 「离开再回来」时已完成的才消失）。设置页同理。
   */
  const selectTab = useCallback((next: TabKey) => {
    setShowSettings(false)
    setTab(next)
    setVisitCount((prev) => ({ ...prev, [next]: prev[next] + 1 }))
  }, [])

  const tzNotice = timezoneNotice(session)

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
      {/* 顶部：标题 + 右上角头像。设置页时标题换成「设置」与返回 */}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingHorizontal: theme.space.lg,
          paddingTop: theme.space.sm,
        }}
      >
        <AppText variant="title" weight="semibold">
          {showSettings ? '设置' : 'Time Manager'}
        </AppText>
        {showSettings ? (
          <Tap onPress={() => setShowSettings(false)} accessibilityLabel="返回">
            <AppText variant="body" color={theme.colors.accent}>
              返回
            </AppText>
          </Tap>
        ) : (
          <Tap onPress={() => setShowSettings(true)} accessibilityLabel="设置">
            <View
              style={{
                width: 30,
                height: 30,
                borderRadius: 999,
                backgroundColor: theme.colors.surfaceAlt,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <AppText variant="caption" muted>
                ⚙
              </AppText>
            </View>
          </Tap>
        )}
      </View>

      {/* 业务时区未经服务端确认时的提示 —— 这一条**必须可见**：
          时区错了「今天」会整体差一天，而界面看起来完全正常 */}
      {tzNotice !== null && (
        <View style={{ paddingHorizontal: theme.space.lg, paddingTop: theme.space.xs }}>
          <AppText variant="micro" color={theme.colors.warning}>
            {tzNotice}
          </AppText>
        </View>
      )}

      <View style={{ flex: 1, paddingTop: theme.space.xs }}>
        {showSettings ? (
          <SettingsScreen />
        ) : tab === 'today' ? (
          /* key 里带 visitCount → 重新进入时整棵子树重挂载（C1 的落点，见顶部说明 2） */
          <TodayScreen
            key={`today-${String(visitCount.today)}`}
            onOpenSettings={() => setShowSettings(true)}
          />
        ) : tab === 'calendar' ? (
          <CalendarScreen key={`calendar-${String(visitCount.calendar)}`} />
        ) : tab === 'tasks' ? (
          <TasksScreen key={`tasks-${String(visitCount.tasks)}`} />
        ) : (
          <GoalsScreen key={`goals-${String(visitCount.goals)}`} />
        )}
      </View>

      {/* 底部标签栏 */}
      <View
        style={{
          flexDirection: 'row',
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: theme.colors.hairline,
          backgroundColor: theme.colors.surface,
        }}
      >
        {TABS.map((item) => {
          const active = !showSettings && tab === item.key
          return (
            <Tap
              key={item.key}
              onPress={() => selectTab(item.key)}
              accessibilityLabel={item.label}
              style={{ flex: 1 }}
            >
              <View style={{ alignItems: 'center', paddingVertical: theme.space.md }}>
                <AppText
                  variant="caption"
                  weight={active ? 'semibold' : 'regular'}
                  color={active ? theme.colors.accent : theme.colors.textMuted}
                >
                  {item.label}
                </AppText>
              </View>
            </Tap>
          )
        })}
      </View>
    </View>
  )
}
