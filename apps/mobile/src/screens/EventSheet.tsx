import { Modal, View } from 'react-native'
import type { EventOccurrence } from '@tm/shared/contracts'
import { useTheme } from '../theme/useTheme.js'
import { AppText, Card, Divider, Tap } from '../components/primitives.js'
import { blockPalette, typeLabel } from '../components/block-palette.js'
import { clockOf, humanizeDuration } from '../data/time.js'

/**
 * 日程详情面板。
 *
 * 存在的必要性来自设计**只用颜色**编码类型（B1）：色弱用户与读屏用户
 * 从时间轴的块上拿不到「这是什么类型」。这个面板是把信息补回来的地方 ——
 * **明确写出「考试」「准备」这些字**，并显示父日程名。
 *
 * 目前是**只读**的：修改/删除要走乐观更新 + 冲突处理，而真实接口由 B 线并行实现。
 * 假数据模式下写入会明确报错（见 `data/hooks.ts` 的 `mutations`），
 * 不假装成功。这里因此只显示，不放一个按下去没反应的按钮。
 */
export function EventSheet({
  occurrence,
  onClose,
}: {
  occurrence: EventOccurrence | null
  onClose: () => void
}) {
  const theme = useTheme()

  if (occurrence === null) return null

  const palette = blockPalette(occurrence, theme)
  const start = new Date(occurrence.startAt)
  const end = new Date(start.getTime() + occurrence.durationMin * 60_000)

  const rows: { label: string; value: string }[] = [
    { label: '类型', value: typeLabel(occurrence.type) },
    {
      label: '时间',
      value: occurrence.isAllDay
        ? '全天'
        : `${clockOf(start)} – ${clockOf(end)}（${humanizeDuration(occurrence.durationMin)}）`,
    },
  ]
  // 地点排在时间之后 —— 「何时、何地」是同一组事实。
  // **没填就整行不出现**：一行「地点：（空）」是噪音，不是信息。
  if (occurrence.location !== null && occurrence.location.length > 0) {
    rows.push({ label: '地点', value: occurrence.location })
  }
  if (occurrence.description !== null && occurrence.description.length > 0) {
    rows.push({ label: '说明', value: occurrence.description })
  }
  if (occurrence.rrule !== null) {
    rows.push({ label: '重复规则', value: occurrence.rrule })
  }
  if (occurrence.source === 'fudan') {
    rows.push({ label: '来源', value: '来自教务（抓取）' })
  }
  if (occurrence.userModified) {
    rows.push({ label: '注意', value: '这条你手动改过，同步时不会被覆盖' })
  }
  if (occurrence.missingFromSource) {
    rows.push({ label: '注意', value: '教务侧已看不到这条（可能是课程调整），需要你自己确认' })
  }

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <Tap onPress={onClose} style={{ flex: 1, backgroundColor: theme.colors.scrim }}>
        <View style={{ flex: 1, justifyContent: 'flex-end' }}>
          {/* 面板本身不该把点击传给遮罩，否则点里面就关了 */}
          <Tap>
            <Card
              style={{
                borderTopLeftRadius: theme.radius.card,
                borderTopRightRadius: theme.radius.card,
                paddingBottom: theme.space.xl,
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}>
                <View
                  style={{
                    width: 4,
                    height: 22,
                    borderRadius: 2,
                    backgroundColor: palette.bar,
                  }}
                />
                <AppText variant="title" weight="semibold" style={{ flex: 1 }}>
                  {occurrence.title}
                </AppText>
                {occurrence.isImportant && (
                  <AppText variant="body" color={palette.bar}>
                    ★
                  </AppText>
                )}
              </View>

              <Divider style={{ marginVertical: theme.space.md }} />

              {rows.map((row) => (
                <View
                  key={row.label}
                  style={{
                    flexDirection: 'row',
                    gap: theme.space.md,
                    paddingVertical: theme.space.xs,
                  }}
                >
                  <AppText variant="caption" muted style={{ width: 64 }}>
                    {row.label}
                  </AppText>
                  <AppText variant="body" style={{ flex: 1 }}>
                    {row.value}
                  </AppText>
                </View>
              ))}

              <Divider style={{ marginVertical: theme.space.md }} />

              <Tap onPress={onClose}>
                <View style={{ alignItems: 'center', paddingVertical: theme.space.sm }}>
                  <AppText variant="body" color={theme.colors.accent} weight="medium">
                    关闭
                  </AppText>
                </View>
              </Tap>
            </Card>
          </Tap>
        </View>
      </Tap>
    </Modal>
  )
}
