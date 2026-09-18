import { useCallback, useEffect, useState } from 'react'
import { ScrollView, View } from 'react-native'
import type { Failure } from '@tm/shared/contracts'
import { useTheme, useThemeOverride } from '../theme/useTheme.js'
import { AppText, Banner, Card, Divider, Tap } from '../components/primitives.js'
import { useSyncStatus } from '../data/hooks.js'
import { useSession } from '../data/session.js'
import { clearCache } from '@tm/shared/data'
import { asyncStorageAdapter } from '../data/storage.js'
import { DEFAULT_TZID, USE_FIXTURES } from '../data/config.js'
import { humanizeSince } from '../data/time.js'
import {
  cancelAll,
  collectDiagnostics,
  getPermissionState,
  listScheduled,
  requestPermission,
  verifyScheduling,
  type NotificationDiagnostics,
  type PermissionState,
  type VerifyResult,
} from '../notifications/index.js'
import { runRecurrenceRuntimeCheck, type RuntimeCheckReport } from '../dev/rrule-runtime-check.js'

/**
 * 设置页。
 *
 * 五组（`docs/视图与交互设计.md` §1.2）：账号与安全 / AI / 复旦 / 提醒 / 外观。
 *
 * ## 最重要的一组是「复旦同步」
 * `docs/视图与交互设计.md` §1.3 把「数据与同步」列为**必须做，不是锦上添花**：
 * 架构已定「cron 失败不重试、运行日志只留 1 小时」，
 * 所以**必须由界面告诉你「上次抓取什么时候、成没成、为什么没成」**，
 * 否则「抓取失败一周而无人察觉」是必然结果。
 *
 * 所以这一页的失败条目区是**展开可见原始内容**的，不是一句话摘要。
 */
export function SettingsScreen() {
  const theme = useTheme()
  const session = useSession()
  const sync = useSyncStatus()
  const themeOverride = useThemeOverride()

  return (
    <ScrollView
      contentContainerStyle={{
        padding: theme.space.lg,
        paddingBottom: theme.space.xxl,
        gap: theme.space.md,
      }}
    >
      <AppText variant="heading" weight="semibold">
        设置
      </AppText>

      {/* ── 同步状态与失败条目 ───────────────────────────────────────────── */}
      <Section title="复旦同步">
        <Row label="业务时区">
          <AppText variant="caption" muted numeric>
            {session.tzid}
            {session.tzConfirmed ? '（已由服务端确认）' : '（本地默认，未经服务端确认）'}
          </AppText>
        </Row>
        <Divider style={{ marginVertical: theme.space.sm }} />
        {sync.data === null ? (
          <AppText variant="caption" muted>
            {sync.loadError === null ? '正在读取同步状态…' : `读取失败：${sync.loadError}`}
          </AppText>
        ) : (
          <>
            <Row label="上次同步">
              <AppText variant="caption" muted numeric>
                {sync.data.lastRun === null
                  ? '还没同步过'
                  : `${humanizeSince(sync.data.lastRun.startedAt, session.now)} · ${sync.data.lastRun.status}`}
              </AppText>
            </Row>
            {sync.data.lastRun?.errorSummary != null && (
              <>
                <Divider style={{ marginVertical: theme.space.sm }} />
                <Row label="摘要">
                  <AppText variant="caption" color={theme.colors.danger}>
                    {sync.data.lastRun.errorSummary}
                  </AppText>
                </Row>
              </>
            )}

            <Divider style={{ marginVertical: theme.space.sm }} />
            <AppText variant="caption" muted style={{ marginBottom: theme.space.xs }}>
              失败条目（{sync.data.failures.length} 条）
            </AppText>
            {sync.data.failures.length === 0 ? (
              <AppText variant="caption" muted>
                没有失败条目
              </AppText>
            ) : (
              sync.data.failures.map((failure) => (
                <FailureItem key={failure.id} failure={failure} />
              ))
            )}
          </>
        )}
      </Section>

      {/* ── 提醒（本地通知）─────────────────────────────────────────────── */}
      <Section title="提醒">
        <NotificationSection />
      </Section>

      {/* ── AI ─────────────────────────────────────────────────────────── */}
      <Section title="AI">
        <AppText variant="caption" muted>
          AI 提取的确认界面在 P1 之后接上（当前 P1-D 只交付移动端界面与数据层骨架）。
          模型配置（DeepSeek api_key）在服务端加密存储，**接口只进不出**。
        </AppText>
      </Section>

      {/* ── 账号与安全 ─────────────────────────────────────────────────── */}
      <Section title="账号与安全">
        <AppText variant="caption" muted>
          登录与注册在 P4 实现（当前契约已冻结：会话 30 天 + 滑动续期， 移动端用 Bearer +
          expo-secure-store 存储）。
        </AppText>
      </Section>

      {/* ── 外观 ───────────────────────────────────────────────────────── */}
      <Section title="外观">
        <View style={{ flexDirection: 'row', gap: theme.space.sm }}>
          {(
            [
              { key: null, label: '跟随系统' },
              { key: 'light' as const, label: '始终浅色' },
              { key: 'dark' as const, label: '始终深色' },
            ] as const
          ).map((option) => {
            const active = themeOverride.scheme === option.key
            return (
              <ThemeOption
                key={option.label}
                label={option.label}
                active={active}
                onPress={() => {
                  themeOverride.setScheme(option.key)
                }}
              />
            )
          })}
        </View>
        <AppText variant="micro" muted style={{ marginTop: theme.space.sm }}>
          暗色模式第一版就做（B2）—— 晚上看明天的安排是真实高频场景， 以后补的代价是双倍。
        </AppText>
      </Section>

      {/* ── 开发期工具（假数据模式下才显示）──────────────────────────── */}
      {USE_FIXTURES && (
        <Section title="开发期工具">
          <AppText variant="caption" muted style={{ marginBottom: theme.space.sm }}>
            当前为**假数据模式**（{DEFAULT_TZID}，固定时刻 {session.now.toISOString()}）。
            服务端接口由 B 线并行实现，接上后把 `src/data/config.ts` 的 `USE_FIXTURES` 改成 false
            并删除 `src/dev/fixtures.ts`。
          </AppText>

          <View style={{ flexDirection: 'row', gap: theme.space.sm, flexWrap: 'wrap' }}>
            <SmallButton
              label="当前时刻 +1 小时"
              onPress={() => {
                session.shiftNow(60)
              }}
            />
            <SmallButton
              label="当前时刻 +1 天"
              onPress={() => {
                session.shiftNow(60 * 24)
              }}
            />
            <SmallButton
              label="重置缓存"
              onPress={() => {
                void clearCache(asyncStorageAdapter)
              }}
            />
          </View>

          <Divider style={{ marginVertical: theme.space.md }} />
          <RuntimeCheckSection />
        </Section>
      )}

      <AppText variant="micro" muted style={{ textAlign: 'center' }}>
        Time Manager · P1-D 移动端骨架
      </AppText>
    </ScrollView>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// 组件
// ─────────────────────────────────────────────────────────────────────────────

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  const theme = useTheme()
  return (
    <Card>
      <AppText variant="title" weight="semibold" style={{ marginBottom: theme.space.sm }}>
        {title}
      </AppText>
      {children}
    </Card>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  const theme = useTheme()
  return (
    <View style={{ flexDirection: 'row', gap: theme.space.md, alignItems: 'flex-start' }}>
      <AppText variant="caption" muted style={{ width: 72 }}>
        {label}
      </AppText>
      <View style={{ flex: 1 }}>{children}</View>
    </View>
  )
}

function ThemeOption({
  label,
  active,
  onPress,
}: {
  label: string
  active: boolean
  onPress: () => void
}) {
  const theme = useTheme()
  return (
    <Tap onPress={onPress}>
      <View
        style={{
          paddingHorizontal: theme.space.md,
          paddingVertical: theme.space.xs,
          borderRadius: theme.radius.pill,
          backgroundColor: active ? theme.colors.accentSoft : theme.colors.surfaceAlt,
          borderWidth: 1,
          borderColor: active ? theme.colors.accent : 'transparent',
        }}
      >
        <AppText variant="caption" color={active ? theme.colors.accent : theme.colors.textMuted}>
          {label}
        </AppText>
      </View>
    </Tap>
  )
}

function SmallButton({ label, onPress }: { label: string; onPress: () => void }) {
  const theme = useTheme()
  return (
    <Tap onPress={onPress}>
      <View
        style={{
          paddingHorizontal: theme.space.md,
          paddingVertical: theme.space.xs,
          borderRadius: theme.radius.pill,
          borderWidth: 1,
          borderColor: theme.colors.accent,
        }}
      >
        <AppText variant="caption" color={theme.colors.accent}>
          {label}
        </AppText>
      </View>
    </Tap>
  )
}

/**
 * 一条失败条目 —— **显示原始内容片段**，不是一句话摘要。
 *
 * 依据：`docs/drafts/数据一致性与任务可靠性设计.md` §1.3、§1.4。
 * 铁律要求「把原始出错内容交给我」，一句话摘要做不到。
 * 所以这里有三个必须显示的东西：**期望**、**实际内容片段**、
 * **是否被截断**（`actualFullLength` 非空即表示截断过，必须标出来）。
 */
function FailureItem({ failure }: { failure: Failure }) {
  const theme = useTheme()
  const [expanded, setExpanded] = useState(false)

  return (
    <View
      style={{
        backgroundColor: theme.colors.dangerSoft,
        borderRadius: theme.radius.block,
        padding: theme.space.sm,
        marginBottom: theme.space.sm,
      }}
    >
      <Tap onPress={() => setExpanded((prev) => !prev)}>
        <View style={{ gap: 2 }}>
          <AppText variant="caption" weight="medium" color={theme.colors.danger}>
            {failure.stage} · {failure.source}
            {failure.itemRef !== null ? ` · ${failure.itemRef}` : ''}
          </AppText>
          <AppText variant="caption">{failure.message}</AppText>
          <AppText variant="micro" muted>
            {expanded ? '收起原始内容' : '展开看原始内容'}
          </AppText>
        </View>
      </Tap>

      {expanded && (
        <View style={{ marginTop: theme.space.sm, gap: theme.space.xs }}>
          {failure.expected !== null && (
            <View>
              <AppText variant="micro" muted>
                期望
              </AppText>
              <AppText variant="caption">{failure.expected}</AppText>
            </View>
          )}
          {failure.actual !== null && (
            <View>
              <AppText variant="micro" muted>
                实际内容片段
              </AppText>
              <AppText variant="micro" style={{ fontFamily: 'monospace' }}>
                {failure.actual}
              </AppText>
            </View>
          )}
          {/* ⚠️ 截断必须显式标注 —— 不允许让它看起来像完整内容 */}
          {failure.actualFullLength !== null && (
            <AppText variant="micro" color={theme.colors.warning}>
              已截断：原始内容共 {failure.actualFullLength} 字节，上面只是出错位置的上下文
            </AppText>
          )}
        </View>
      )}
    </View>
  )
}

/** 通知自检区 —— 权限、精确闹钟的**真实状态**、以及一条可发的自检通知 */
function NotificationSection() {
  const theme = useTheme()
  const [permission, setPermission] = useState<PermissionState | null>(null)
  const [diagnostics, setDiagnostics] = useState<NotificationDiagnostics | null>(null)
  const [scheduled, setScheduled] = useState<{ identifier: string; date: unknown }[]>([])
  const [verifyResult, setVerifyResult] = useState<VerifyResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const reload = useCallback(async () => {
    try {
      setPermission(await getPermissionState())
      setDiagnostics(await collectDiagnostics())
      setScheduled(await listScheduled())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  return (
    <View style={{ gap: theme.space.sm }}>
      <Row label="权限">
        <AppText variant="caption" muted>
          {permission === null
            ? '读取中…'
            : permission === 'granted'
              ? '已授予'
              : permission === 'denied'
                ? '已拒绝（需到系统设置里开）'
                : '未申请'}
        </AppText>
      </Row>

      <Row label="精确闹钟">
        <View style={{ gap: 2 }}>
          <AppText variant="caption" muted>
            {/*
              这里**不写「可用」**。expo-notifications 没有暴露
              AlarmManager.canScheduleExactAlarms()，所以 JS 侧无法确知。
              把它显示成「未知」是唯一诚实的做法。
            */}
            {diagnostics === null ? '读取中…' : '未知（JS 侧无法读取该系统权限）'}
          </AppText>
          {diagnostics?.androidApiLevel != null && diagnostics.androidApiLevel >= 31 && (
            <AppText variant="micro" color={theme.colors.warning}>
              Android 12+：拿不到精确闹钟权限时，系统会**静默降级**为非精确闹钟，
              可能晚几分钟到几十分钟且不报错。
            </AppText>
          )}
        </View>
      </Row>

      <Row label="已排定">
        <AppText variant="caption" muted numeric>
          {scheduled.length} 条
          {scheduled.length > 0
            ? `（${scheduled
                .map((s) => (typeof s.date === 'string' ? s.date : '未知日期'))
                .join('、')}）`
            : ''}
        </AppText>
      </Row>

      <View style={{ flexDirection: 'row', gap: theme.space.sm, flexWrap: 'wrap' }}>
        <SmallButton
          label="申请通知权限"
          onPress={() => {
            void (async () => {
              setBusy(true)
              setError(null)
              try {
                setPermission(await requestPermission())
                await reload()
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : String(cause))
              } finally {
                setBusy(false)
              }
            })()
          }}
        />
        <SmallButton
          label={busy ? '处理中…' : '排一条 60 秒后的自检'}
          onPress={() => {
            void (async () => {
              setBusy(true)
              setError(null)
              try {
                setVerifyResult(await verifyScheduling(60))
                await reload()
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : String(cause))
              } finally {
                setBusy(false)
              }
            })()
          }}
        />
        <SmallButton
          label="取消全部已排定"
          onPress={() => {
            void (async () => {
              try {
                await cancelAll()
                await reload()
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : String(cause))
              }
            })()
          }}
        />
      </View>

      {error !== null && <Banner tone="danger">{error}</Banner>}

      {verifyResult !== null && (
        <Banner tone={verifyResult.ok ? 'info' : 'danger'}>{verifyResult.message}</Banner>
      )}

      {diagnostics !== null && (
        <View style={{ gap: theme.space.xs, marginTop: theme.space.xs }}>
          {diagnostics.notes.map((note) => (
            <AppText key={note} variant="micro" muted>
              · {note}
            </AppText>
          ))}
        </View>
      )}
    </View>
  )
}

/**
 * `rrule-temporal` 运行时自检区 —— **P1-D 的关键交付**。
 *
 * 见 `src/dev/rrule-runtime-check.ts` 顶部的完整说明。
 * 要点：本区**只展示事实，不给结论**。「Hermes 上能不能用」必须在真机上跑过才写。
 */
function RuntimeCheckSection() {
  const theme = useTheme()
  const [report, setReport] = useState<RuntimeCheckReport | null>(null)

  return (
    <View style={{ gap: theme.space.sm }}>
      <AppText variant="caption" weight="medium">
        重复规则展开自检（rrule-temporal）
      </AppText>
      <AppText variant="micro" muted>
        这一项验证的是：**本机引擎**上 RRULE 展开的结果对不对（尤其「周次不连续不丢次数」）。
        打包链路已在 Metro 上实测通过，但 **Hermes 的运行时行为未经验证** ——
        请在**真机**上点下面这个按钮，把结果记下来。
      </AppText>

      <SmallButton
        label={report === null ? '跑一遍自检' : '再跑一遍'}
        onPress={() => {
          setReport(runRecurrenceRuntimeCheck())
        }}
      />

      {report !== null && (
        <View
          style={{
            backgroundColor: theme.colors.surfaceAlt,
            borderRadius: theme.radius.block,
            padding: theme.space.sm,
            gap: theme.space.xs,
          }}
        >
          <AppText variant="micro" muted>
            运行环境：{report.environment}
          </AppText>

          {report.error !== null && (
            <AppText variant="caption" color={theme.colors.danger}>
              抛错：{report.error}
            </AppText>
          )}

          {report.lines.map((line) => (
            <View key={line.label} style={{ gap: 1 }}>
              <AppText
                variant="micro"
                color={
                  line.pass === false
                    ? theme.colors.danger
                    : line.pass === true
                      ? theme.colors.success
                      : theme.colors.textMuted
                }
              >
                {line.pass === false ? '✗' : line.pass === true ? '✓' : '?'} {line.label}
              </AppText>
              <AppText variant="micro" muted>
                实际：{line.actual}
              </AppText>
              {line.expected !== null && (
                <AppText variant="micro" muted>
                  期望：{line.expected}
                </AppText>
              )}
            </View>
          ))}

          <Divider style={{ marginVertical: theme.space.xs }} />

          <AppText variant="micro" muted>
            引擎能力：
            {Object.entries(report.capabilities)
              .map(([key, value]) => `${key}=${value}`)
              .join('  ')}
          </AppText>

          <AppText variant="caption">{report.summary}</AppText>
        </View>
      )}
    </View>
  )
}
