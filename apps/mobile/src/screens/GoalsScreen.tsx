import { useMemo, useState } from 'react'
import { ScrollView, View } from 'react-native'
import type { GoalRow } from '@tm/shared/contracts'
import { useTheme } from '../theme/useTheme.js'
import { AppText, Banner, Card, Divider, Tap } from '../components/primitives.js'
import { useGoals } from '../data/hooks.js'

/**
 * 目标页 —— 卡片 + 进度条（`12/20 次`），加一个「已完成」折叠区
 * （D2 用户已定：**要折叠区，不完成即删**）。
 *
 * 为什么不做「完成即删」：目标删掉就失去了「这一年我做到了什么」的记录。
 *
 * ## 两种目标形态
 * `targetValue` 为 `null` 时**不按数值衡量**（只想记一件事做没做），
 * 界面显示打勾而不是进度条 —— 硬套一个 `0/1` 进度条是造数据。
 */
export function GoalsScreen() {
  const theme = useTheme()
  const goals = useGoals()
  const [showCompleted, setShowCompleted] = useState(true)

  const { active, completed } = useMemo(() => {
    const all = goals.data ?? []
    return {
      /** 「已完成」的判定：有目标值且已达/超过；没有目标值的不算完成 */
      active: all.filter((g) => g.targetValue === null || g.currentValue < g.targetValue),
      completed: all.filter((g) => g.targetValue !== null && g.currentValue >= g.targetValue),
    }
  }, [goals.data])

  return (
    <View style={{ flex: 1 }}>
      <View style={{ paddingHorizontal: theme.space.lg, paddingTop: theme.space.lg }}>
        <AppText variant="heading" weight="semibold">
          长期目标
        </AppText>
        <AppText variant="caption" muted style={{ marginTop: 2 }}>
          {goals.data === null
            ? '正在读取…'
            : `进行中 ${String(active.length)} 个 · 已完成 ${String(completed.length)} 个`}
        </AppText>
      </View>

      <View
        style={{
          paddingHorizontal: theme.space.lg,
          paddingTop: theme.space.sm,
          gap: theme.space.xs,
        }}
      >
        {goals.loadError !== null && <Banner tone="danger">目标读取失败：{goals.loadError}</Banner>}
        {goals.refreshError !== null && (
          <Banner tone="warning">更新失败，以下可能不是最新：{goals.refreshError}</Banner>
        )}
      </View>

      <ScrollView
        contentContainerStyle={{
          padding: theme.space.lg,
          paddingBottom: theme.space.xxl,
          gap: theme.space.md,
        }}
      >
        {goals.data !== null && goals.data.length === 0 && (
          <Card style={{ alignItems: 'center', paddingVertical: theme.space.xxl }}>
            <AppText variant="body" muted>
              还没有目标
            </AppText>
            <AppText variant="caption" muted style={{ marginTop: theme.space.xs }}>
              目标的添加在 P1 之后接上真实接口
            </AppText>
          </Card>
        )}

        {active.map((goal) => (
          <GoalCard key={goal.id} goal={goal} />
        ))}

        {completed.length > 0 && (
          <Card>
            <Tap onPress={() => setShowCompleted((prev) => !prev)}>
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <AppText variant="caption" weight="medium" muted>
                  已完成 · {completed.length} 个
                </AppText>
                <AppText variant="caption" muted>
                  {showCompleted ? '收起' : '展开'}
                </AppText>
              </View>
            </Tap>
            {showCompleted && (
              <>
                <Divider style={{ marginVertical: theme.space.sm }} />
                {completed.map((goal) => (
                  <GoalCard key={goal.id} goal={goal} />
                ))}
              </>
            )}
          </Card>
        )}
      </ScrollView>
    </View>
  )
}

function GoalCard({ goal }: { goal: GoalRow }) {
  const theme = useTheme()

  const hasTarget = goal.targetValue !== null && goal.targetValue > 0
  const ratio = hasTarget ? Math.min(goal.currentValue / (goal.targetValue ?? 1), 1) : 0
  const reached = hasTarget && goal.currentValue >= (goal.targetValue ?? 0)

  return (
    <Card>
      <View style={{ gap: theme.space.xs }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}>
          <AppText variant="body" weight="medium" style={{ flex: 1 }} numberOfLines={2}>
            {goal.title}
          </AppText>
          {reached && (
            <AppText variant="caption" color={theme.colors.success}>
              已完成
            </AppText>
          )}
        </View>

        {goal.description !== null && goal.description.length > 0 && (
          <AppText variant="caption" muted>
            {goal.description}
          </AppText>
        )}

        {hasTarget ? (
          <>
            {/* 进度条：达成时用成功色，未达成用强调色 —— 不引入第二个装饰色 */}
            <View
              style={{
                height: 6,
                borderRadius: 999,
                backgroundColor: theme.colors.surfaceAlt,
                overflow: 'hidden',
                marginTop: theme.space.xs,
              }}
            >
              <View
                style={{
                  /**
                   * ⚠️ 类型断言不是偷懒：RN 的 `DimensionValue` 要的是
                   * `` `${number}%` `` 这个**模板字面量类型**，而运行时拼出来的
                   * `string` 推不出它。数值本身由 `Math.min(…, 1)` 保证在 0–100，
                   * 所以这里断言是安全的；不用 `as any` 是为了保住其余字段的检查。
                   */
                  width: `${String(Math.round(ratio * 100))}%` as `${number}%`,
                  height: 6,
                  borderRadius: 999,
                  backgroundColor: reached ? theme.colors.success : theme.colors.accent,
                }}
              />
            </View>
            <AppText variant="caption" muted numeric>
              {goal.currentValue}/{goal.targetValue} {goal.unit ?? ''}
            </AppText>
          </>
        ) : (
          /* 没有目标值 → 不按数值衡量，显示打勾而不是硬造一个 0/1 进度条 */
          <AppText variant="caption" muted>
            不按数值衡量
          </AppText>
        )}
      </View>
    </Card>
  )
}
