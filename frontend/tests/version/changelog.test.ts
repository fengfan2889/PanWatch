import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import changelog from '@/data/changelog.json'

interface ChangelogItem {
  module?: string
  kind?: string
  text: string
}

interface ChangelogRelease {
  version: string
  released_at: string
  title?: string
  items: ChangelogItem[]
}

// vitest 的 cwd 是 frontend/，VERSION 在仓库根；jsdom 下 import.meta.url 不是 file: 协议，不能用它定位
const VERSION = readFileSync(resolve(process.cwd(), '..', 'VERSION'), 'utf8').trim()
const RELEASES = (changelog as { releases: ChangelogRelease[] }).releases
const VERSION_PATTERN = /^\d+\.\d+\.\d+-\d{14}$/

// 这两个集合要和 i18n 的 version.modules / version.kinds 对应，
// 否则弹窗里会直接显示内部 key（labelOrRaw 的兜底）。
const KNOWN_MODULES = new Set(['version', 'kline', 'indicator', 'scoring', 'ui', 'deploy', 'other'])
const KNOWN_KINDS = new Set(['feat', 'fix', 'refactor', 'chore', 'docs', 'test', 'perf', 'style'])

function stampOf(version: string): string {
  return version.slice(version.lastIndexOf('-') + 1)
}

// released_at 带时区偏移，直接按字面量比对时间戳，避免测试机时区不同导致误判
function stampFromIso(iso: string): string | null {
  const match = iso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/)
  return match ? match.slice(1).join('') : null
}

describe('更新说明数据', () => {
  it('VERSION 文件与最新一条更新说明是同一个版本', () => {
    expect(VERSION).toMatch(VERSION_PATTERN)
    expect(RELEASES[0]?.version).toBe(VERSION)
  })

  it('版本号都带 14 位时间戳且不重复', () => {
    const versions = RELEASES.map((release) => release.version)
    versions.forEach((version) => expect(version).toMatch(VERSION_PATTERN))
    expect(new Set(versions).size).toBe(versions.length)
  })

  it('按发布时间倒序排列', () => {
    const stamps = RELEASES.map((release) => stampOf(release.version))
    expect(stamps).toEqual([...stamps].sort().reverse())
  })

  it('released_at 与版本号里的时间戳一致', () => {
    RELEASES.forEach((release) => {
      expect(stampFromIso(release.released_at)).toBe(stampOf(release.version))
      expect(Number.isNaN(new Date(release.released_at).getTime())).toBe(false)
    })
  })

  it('每条都有变更条目，模块与类型在可翻译范围内', () => {
    RELEASES.forEach((release) => {
      expect(release.items.length).toBeGreaterThan(0)
      release.items.forEach((item) => {
        expect(item.text.trim().length).toBeGreaterThan(0)
        expect(KNOWN_MODULES.has(item.module || 'other')).toBe(true)
        if (item.kind) expect(KNOWN_KINDS.has(item.kind)).toBe(true)
      })
    })
  })
})
