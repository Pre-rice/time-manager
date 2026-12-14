/**
 * 日历标识服务 —— 节日预设（全局共享）+ 用户自定义特殊日期。
 *
 * ## 为什么预设是**代码内置常量**而不是抓来的
 *
 * 见 `docs/drafts/P0-契约与骨架设计.md` §5.5.1（已定案选 A）：节假日是低频、公开、
 * 结构极简的数据（「日期 → 类型」），抓取带来的失败面远大于收益；
 * 而「服务端存 + 全局共享」意味着**改一次代码部署后所有用户立刻生效**，
 * 朋友不用更新 App。
 *
 * ## 数据来源（可溯源，不是编的）
 *
 * 下面的预设逐条抄自 **《国务院办公厅关于2026年部分节假日安排的通知》**
 * （国办发明电〔2025〕7号，2025-11-04 发布）：
 * <https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm>
 *
 * **必须每年更新一次**：中国法定节假日安排每年由国务院发通知调整，
 * 且包含「调休上班日」（某个周六要上班）。预设过期会让**错的放假日**
 * 让人以为能休息 —— 那比没有预设更糟。
 */
import { and, asc, eq, gte, isNull, lt, ne, or } from 'drizzle-orm'
import { calendarMarkers } from '../db/schema.js'
import type { CalendarMarker, MarkerKind } from '@tm/shared/contracts'
import { ValidationError } from '../lib/errors.js'
import { toCalendarMarker } from './mappers.js'
import type { AppDeps } from '../types.js'
import type { Database } from '../db/client.js'

/**
 * 预设数据集版本号。
 *
 * 用「通知的发文字号 + 成文日期」而不是 `v1` / `v2`：这个字符串会随标记一起入库，
 * 若日后发现某天标错了，能凭它一眼看出库里那份是从哪份文件抄来的。`v1` 做不到。
 */
export const PRESET_VERSION = '国办发明电〔2025〕7号@2025-11-04'

/** 一条预设标记（入库前的形态，日期是年月日） */
interface PresetMarker {
  year: number
  month: number
  day: number
  kind: MarkerKind
  label: string
}

/**
 * 2026 年放假与调休安排 —— 逐条对应通知原文的七条。
 *
 * ⚠️ 一处**需要解释的取舍**：只标出通知明确规定的**放假日**与**调休上班日**，
 * 不逐天写死其余日期的性质。原因：通知只规定这两类，
 * 「其余日子是不是工作日」由「是不是周末」这个通用规则决定，
 * 逐天写死会产生一份必须手工维护、且必然与通用规则打架的第二份数据。
 */
const PRESET_MARKERS: readonly PresetMarker[] = [
  // 一、元旦：1月1日（周四）至3日（周六）放假调休，共3天。1月4日（周日）上班。
  { year: 2026, month: 1, day: 1, kind: 'holiday', label: '元旦放假' },
  { year: 2026, month: 1, day: 2, kind: 'holiday', label: '元旦放假' },
  { year: 2026, month: 1, day: 3, kind: 'holiday', label: '元旦放假' },
  { year: 2026, month: 1, day: 4, kind: 'adjusted_workday', label: '元旦调休上班' },

  // 二、春节：2月15日（腊月二十八、周日）至23日（正月初七、周一）放假调休，共9天。
  //     2月14日（周六）、2月28日（周六）上班。
  { year: 2026, month: 2, day: 15, kind: 'holiday', label: '春节放假' },
  { year: 2026, month: 2, day: 16, kind: 'holiday', label: '春节放假' },
  { year: 2026, month: 2, day: 17, kind: 'holiday', label: '春节放假' },
  { year: 2026, month: 2, day: 18, kind: 'holiday', label: '春节放假' },
  { year: 2026, month: 2, day: 19, kind: 'holiday', label: '春节放假' },
  { year: 2026, month: 2, day: 20, kind: 'holiday', label: '春节放假' },
  { year: 2026, month: 2, day: 21, kind: 'holiday', label: '春节放假' },
  { year: 2026, month: 2, day: 22, kind: 'holiday', label: '春节放假' },
  { year: 2026, month: 2, day: 23, kind: 'holiday', label: '春节放假' },
  { year: 2026, month: 2, day: 14, kind: 'adjusted_workday', label: '春节调休上班' },
  { year: 2026, month: 2, day: 28, kind: 'adjusted_workday', label: '春节调休上班' },

  // 三、清明节：4月4日（周六）至6日（周一）放假，共3天。（无调休）
  { year: 2026, month: 4, day: 4, kind: 'holiday', label: '清明节放假' },
  { year: 2026, month: 4, day: 5, kind: 'holiday', label: '清明节放假' },
  { year: 2026, month: 4, day: 6, kind: 'holiday', label: '清明节放假' },

  // 四、劳动节：5月1日（周五）至5日（周二）放假调休，共5天。5月9日（周六）上班。
  { year: 2026, month: 5, day: 1, kind: 'holiday', label: '劳动节放假' },
  { year: 2026, month: 5, day: 2, kind: 'holiday', label: '劳动节放假' },
  { year: 2026, month: 5, day: 3, kind: 'holiday', label: '劳动节放假' },
  { year: 2026, month: 5, day: 4, kind: 'holiday', label: '劳动节放假' },
  { year: 2026, month: 5, day: 5, kind: 'holiday', label: '劳动节放假' },
  { year: 2026, month: 5, day: 9, kind: 'adjusted_workday', label: '劳动节调休上班' },

  // 五、端午节：6月19日（周五）至21日（周日）放假，共3天。（无调休）
  { year: 2026, month: 6, day: 19, kind: 'holiday', label: '端午节放假' },
  { year: 2026, month: 6, day: 20, kind: 'holiday', label: '端午节放假' },
  { year: 2026, month: 6, day: 21, kind: 'holiday', label: '端午节放假' },

  // 六、中秋节：9月25日（周五）至27日（周日）放假，共3天。（无调休）
  { year: 2026, month: 9, day: 25, kind: 'holiday', label: '中秋节放假' },
  { year: 2026, month: 9, day: 26, kind: 'holiday', label: '中秋节放假' },
  { year: 2026, month: 9, day: 27, kind: 'holiday', label: '中秋节放假' },

  // 七、国庆节：10月1日（周四）至7日（周三）放假调休，共7天。
  //     9月20日（周日）、10月10日（周六）上班。
  { year: 2026, month: 10, day: 1, kind: 'holiday', label: '国庆节放假' },
  { year: 2026, month: 10, day: 2, kind: 'holiday', label: '国庆节放假' },
  { year: 2026, month: 10, day: 3, kind: 'holiday', label: '国庆节放假' },
  { year: 2026, month: 10, day: 4, kind: 'holiday', label: '国庆节放假' },
  { year: 2026, month: 10, day: 5, kind: 'holiday', label: '国庆节放假' },
  { year: 2026, month: 10, day: 6, kind: 'holiday', label: '国庆节放假' },
  { year: 2026, month: 10, day: 7, kind: 'holiday', label: '国庆节放假' },
  { year: 2026, month: 9, day: 20, kind: 'adjusted_workday', label: '国庆节调休上班' },
  { year: 2026, month: 10, day: 10, kind: 'adjusted_workday', label: '国庆节调休上班' },
]

/** 预设覆盖到的年份 —— 从数据本身算出，不手工维护第二份年份列表 */
export const PRESET_YEARS: readonly number[] = [...new Set(PRESET_MARKERS.map((m) => m.year))].sort(
  (a, b) => a - b,
)

export class MarkersService {
  constructor(private readonly deps: AppDeps) {}

  private get db(): Database {
    return this.deps.db
  }

  /**
   * 该年份的日历标识（系统预设 + 当前用户自定义）。
   *
   * 调用前先 `seedPresets()`，所以**部署后第一次拉取**就能拿到最新预设，
   * 不需要单独跑一条迁移或启动钩子（Vercel 上也没有可靠的启动钩子）。
   *
   * @param year 年份；不传则取业务时区的当年
   * @throws {ValidationError} 该年份没有任何预设数据时**明确报错**，不返回空列表 ——
   *         空列表会被界面渲染成「这一年没有任何假期」，
   *         而真实情况是「预设还没做这一年」。这两件事必须能区分。
   */
  async list(
    userId: string,
    year: number | undefined,
  ): Promise<{ markers: CalendarMarker[]; year: number; presetVersion: string }> {
    const targetYear = year ?? this.deps.tz.businessDate().year
    await this.seedPresets()

    const start = new Date(Date.UTC(targetYear, 0, 1))
    const end = new Date(Date.UTC(targetYear + 1, 0, 1))

    const rows = await this.db
      .select()
      .from(calendarMarkers)
      .where(
        and(
          lt(calendarMarkers.date, end),
          gte(calendarMarkers.date, start),
          // 预设（全局）+ 自己的自定义；**别人的自定义看不到**
          or(isNull(calendarMarkers.userId), eq(calendarMarkers.userId, userId)),
        ),
      )
      .orderBy(asc(calendarMarkers.date), asc(calendarMarkers.kind))

    if (rows.length === 0) {
      throw new ValidationError(
        `没有 ${targetYear} 年的日历标识数据（预设只覆盖 ${PRESET_YEARS.join('、')} 年）` +
          '—— 这不是「这一年没有假期」，是预设还没做这一年。需要更新 PRESET_MARKERS。',
        { year: targetYear, presetVersion: PRESET_VERSION, coveredYears: PRESET_YEARS },
      )
    }

    return {
      markers: rows.map(toCalendarMarker),
      year: targetYear,
      presetVersion: PRESET_VERSION,
    }
  }

  /**
   * 把内置预设写进库（幂等）。
   *
   * 判断依据是**库里现存预设的版本号**，与 `PRESET_VERSION` 不同才重写：
   *   - 版本相同 → 一条写 SQL 都不发（这是常态路径，不能每次请求都全表重写）
   *   - 版本不同 → 同一事务替换旧版本预设
   *
   * 用「删 + 插」而不是 upsert：预设过期时**旧的必须消失**。
   * 只 upsert 的话，去年那份里今年不存在的日期会永远留着 ——
   * 那正是「错的放假日」的来源。
   *
   * ⚠️ 只删 `user_id IS NULL` 的行，**绝不碰用户自定义**。
   */
  async seedPresets(): Promise<{ written: number }> {
    const existing = await this.db
      .select({ version: calendarMarkers.presetVersion })
      .from(calendarMarkers)
      .where(isNull(calendarMarkers.userId))
      .limit(1)

    if (existing[0]?.version === PRESET_VERSION) return { written: 0 }

    const values = PRESET_MARKERS.map((m) => ({
      userId: null,
      // 预设立场：当日 UTC 00:00（既有约定，见 schema.ts 里 calendar_markers.date 的注释），
      // 查询也按 UTC 边界比对
      date: new Date(Date.UTC(m.year, m.month - 1, m.day)),
      kind: m.kind,
      label: m.label,
      presetVersion: PRESET_VERSION,
    }))

    // 并发首次加载时，只移除旧版本，已被同版本请求写入的行由唯一索引去重。
    const [, inserted] = await this.db.batch([
      this.db
        .delete(calendarMarkers)
        .where(
          and(isNull(calendarMarkers.userId), ne(calendarMarkers.presetVersion, PRESET_VERSION)),
        ),
      this.db
        .insert(calendarMarkers)
        .values(values)
        .onConflictDoNothing({
          target: [calendarMarkers.date, calendarMarkers.kind],
          where: isNull(calendarMarkers.userId),
        })
        .returning({ id: calendarMarkers.id }),
    ])
    return { written: inserted.length }
  }
}
