import { ActivityIndicator, View } from 'react-native'
import type { SyncStatusResponse } from '@tm/shared/contracts'
import { useTheme } from '../theme/useTheme.js'
import { AppText, Tap } from './primitives.js'
import { humanizeSince } from '../data/time.js'

/**
 * 同步状态行 —— 由用户决定 C7 定下位置：
 * **同步按钮摆在「X 分钟前同步」那行显示的旁边。**
 *
 * 这一行同时回答 `docs/drafts/数据一致性与任务可靠性设计.md` §3.4 要求的三个问题：
 *   「数据是什么时候的」→ `X 分钟前同步`
 *   「上次同步成功了吗」→ 状态词（成功 / 部分失败 / 失败 / 同步中）
 *   「失败原因是什么」  → 点进去看失败条目（`onPressDetail`）
 *
 * ⚠️ **失败绝不显示成「暂无数据」**（旧项目 4 个页面 `catch (_) => []` 的原样重演）。
 * 所以这里失败一定是**红字 + 具体条数**，且可点开看原始内容片段。
 */
export interface SyncBarProps {
  /** `null` = 还没取到同步状态（此时显示「同步状态未知」，不假装成功） */
  status: SyncStatusResponse | null
  /** 同步状态本身是否加载失败 */
  statusError: string | null
  now: Date
  syncing: boolean
  onSync: () => void
  onPressDetail: () => void
}

type StatusWord = { text: string; tone: 'muted' | 'success' | 'warning' | 'danger' | 'accent' }

function statusWord(status: SyncStatusResponse | null): StatusWord {
  if (status === null) return { text: '同步状态未知', tone: 'muted' }
  const run = status.lastRun
  if (run === null) return { text: '还没同步过', tone: 'muted' }
  switch (run.status) {
    case 'running':
      return { text: '同步中', tone: 'accent' }
    case 'success':
      return { text: '同步成功', tone: 'success' }
    case 'partial':
      return { text: `部分失败 · ${status.failures.length} 条`, tone: 'warning' }
    case 'failed':
      return { text: '同步失败', tone: 'danger' }
    case 'skipped':
      return { text: '已跳过', tone: 'muted' }
  }
}

export function SyncBar({
  status,
  statusError,
  now,
  syncing,
  onSync,
  onPressDetail,
}: SyncBarProps) {
  const theme = useTheme()
  const word = statusWord(status)
  const run = status?.lastRun ?? null

  const toneColor = {
    muted: theme.colors.textMuted,
    success: theme.colors.success,
    warning: theme.colors.warning,
    danger: theme.colors.danger,
    accent: theme.colors.accent,
  }[word.tone]

  const running = syncing || status?.running === true

  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: theme.space.lg,
        paddingVertical: theme.space.sm,
        gap: theme.space.sm,
      }}
    >
      <Tap onPress={onPressDetail} style={{ flexShrink: 1 }}>
        <View style={{ gap: 1 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.xs }}>
            <AppText variant="caption" color={toneColor}>
              {running ? '正在同步…' : word.text}
            </AppText>
            {run !== null && !running && (
              <AppText variant="caption" muted numeric>
                · {humanizeSince(run.startedAt, now)}
              </AppText>
            )}
          </View>

          {/* 失败摘要就在这一行下面，不用点进去才知道「为什么」 */}
          {!running && run?.errorSummary != null && run.errorSummary.length > 0 && (
            <AppText variant="micro" color={theme.colors.danger} numberOfLines={1}>
              {run.errorSummary}
            </AppText>
          )}
          {!running && statusError !== null && (
            <AppText variant="micro" color={theme.colors.danger} numberOfLines={1}>
              取同步状态失败：{statusError}
            </AppText>
          )}
        </View>
      </Tap>

      {/* 用户决定 C7：按钮就在这一行的**旁边** */}
      <Tap onPress={onSync} disabled={running} accessibilityLabel="立即同步">
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: theme.space.xs,
            paddingHorizontal: theme.space.md,
            paddingVertical: theme.space.xs,
            borderRadius: theme.radius.pill,
            borderWidth: 1,
            borderColor: running ? theme.colors.hairline : theme.colors.accent,
          }}
        >
          {running && <ActivityIndicator size="small" color={theme.colors.accent} />}
          <AppText
            variant="caption"
            weight="medium"
            color={running ? theme.colors.textMuted : theme.colors.accent}
          >
            {running ? '同步中' : '同步'}
          </AppText>
        </View>
      </Tap>
    </View>
  )
}
