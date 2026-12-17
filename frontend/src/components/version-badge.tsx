import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@panwatch/base-ui/components/ui/dialog'
import changelog from '@/data/changelog.json'

interface ChangelogItem {
  module?: string
  kind?: string
  text: string
}

interface ChangelogRelease {
  version: string
  released_at?: string
  title?: string
  items?: ChangelogItem[]
}

const RELEASES = ((changelog as { releases?: ChangelogRelease[] }).releases || []).filter(
  (release) => Boolean(release?.version),
)

// i18n 缺 key 时会原样返回 key，用它判断是否需要退回原始标识，避免界面上出现 "version.modules.xxx"
function labelOrRaw(translate: (key: string) => string, key: string | undefined, prefix: string): string {
  if (!key) return ''
  const translated = translate(`${prefix}.${key}`)
  return translated === `${prefix}.${key}` ? key : translated
}

function formatReleasedAt(iso: string | undefined, locale: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

interface VersionBadgeProps {
  version: string
  className?: string
}

/**
 * 页眉/页脚里那行不起眼的版本号，点开是版本更新说明。
 *
 * 版本号来自 `/api/version`（后端读 VERSION 文件），更新说明来自构建时内联的
 * changelog.json，两者都由 scripts/release.py 维护，所以显示的版本一定在列表里。
 */
export default function VersionBadge({ version, className = '' }: VersionBadgeProps) {
  const { t, i18n } = useTranslation('common')
  const [open, setOpen] = useState(false)
  // i18n 的 key 是字面量联合类型，模块/类型是运行时拼出来的，这里放宽成普通函数
  const tr = t as unknown as (key: string) => string
  const locale = useMemo(
    () => ((i18n.resolvedLanguage || i18n.language || 'zh-CN').toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN'),
    [i18n.resolvedLanguage, i18n.language],
  )

  if (!version) return null

  return (
    <>
      {/* 刻意不做 hover 变色、tooltip 和手型光标：这行版本号要和原来的静态文本一模一样 */}
      <button
        type="button"
        onClick={(event) => {
          // 徽标可能被放在链接或可点击行内，这里拦住冒泡避免顺带跳转
          event.preventDefault()
          event.stopPropagation()
          setOpen(true)
        }}
        className={`font-normal ${className} cursor-default`}
      >
        v{version}
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg" onClick={(event) => event.stopPropagation()}>
          <DialogHeader>
            <DialogTitle>{t('version.title')}</DialogTitle>
            <DialogDescription>{t('version.description', { current: version })}</DialogDescription>
          </DialogHeader>

          <div className="max-h-[60vh] space-y-4 overflow-y-auto scrollbar pr-1">
            {RELEASES.length === 0 && (
              <div className="text-[12px] text-muted-foreground">{t('version.empty')}</div>
            )}
            {RELEASES.map((release) => {
              const isCurrent = release.version === version
              return (
                <section key={release.version} className="space-y-1.5">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className={`text-[13px] font-medium ${isCurrent ? 'text-foreground' : 'text-muted-foreground'}`}>
                      v{release.version}
                    </span>
                    {isCurrent && (
                      <span className="rounded bg-primary/12 px-1.5 py-0.5 text-[10px] text-primary">
                        {t('version.current')}
                      </span>
                    )}
                    <span className="text-[11px] text-muted-foreground/70">
                      {formatReleasedAt(release.released_at, locale)}
                    </span>
                  </div>
                  {release.title && (
                    <div className="text-[12px] font-medium text-foreground">{release.title}</div>
                  )}
                  <ul className="space-y-1">
                    {(release.items || []).map((item, index) => (
                      <li key={`${release.version}-${index}`} className="flex gap-2 text-[11px] leading-relaxed">
                        <span className="mt-[3px] shrink-0 rounded bg-accent px-1 text-[10px] text-muted-foreground">
                          {labelOrRaw(tr, item.module, 'version.modules')}
                        </span>
                        <span className="text-muted-foreground">
                          <span className="mr-1 text-muted-foreground/70">
                            {labelOrRaw(tr, item.kind, 'version.kinds')}
                          </span>
                          {item.text}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )
            })}
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
