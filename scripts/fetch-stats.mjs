/**
 * 构建前把博客的统计数字取回来，写进 src/data/blog-stats.json。
 *
 * 为什么要绕这一圈：博客（Hexo，私有仓库）和主页（Vite，公开仓库）
 * 是两个独立仓库，主页既不该去读博客源码，浏览器端也不该在运行时
 * 跨域抓接口 —— 那会把首屏拖慢。压成一个静态 stats.json 之后，
 * 网络请求只发生在构建机上，用户端零成本。
 *
 * 三层保底，任何一层出问题都不会让部署失败：
 *   1. 抓 https://blog.lucky845.top/stats.json（博客构建时产出）
 *   2. 抓不到就沿用 src/data/blog-stats.json 里上一次成功的数据
 *   3. 连文件都没有才写 FALLBACK 常量
 *
 * 只有「抓到的数据能通过校验」才会覆盖本地缓存，
 * 避免博客临时挂掉时把主页数字刷成空值。
 *
 * 公开项目数也在这里取：GitHub 的公开仓库数量（不含 fork、不含已归档），
 * 走 GitHub REST API。它和博客统计互不依赖 —— 任一失败只影响自己那个数字，
 * 各自退回上一次的值，不会互相拖累。
 */
import { writeFile, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const target = resolve(here, '../src/data/blog-stats.json')

const SOURCE = process.env.STATS_URL || 'https://blog.lucky845.top/stats.json'
const TIMEOUT_MS = 10_000
const RETRIES = 2

/**
 * 公开项目数的来源：GitHub 上 lucky845 的公开仓库列表。
 * 口径 = 非 fork 且非 archived 的仓库数（与历史手写的 14/15 对得上）。
 * 未认证的 GitHub API 只有 60 次/小时，CI 里传 GITHUB_TOKEN（5000 次/小时）。
 */
const GITHUB_LOGIN = process.env.GITHUB_LOGIN || 'lucky845'
const GITHUB_REPOS = `https://api.github.com/users/${GITHUB_LOGIN}/repos?per_page=100&type=owner`
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || ''

/** 和 src/data/site.ts 里的 FALLBACK 保持一致，改一处记得改另一处 */
const FALLBACK = {
  posts: 137,
  categories: 23,
  tags: 172,
  archivePages: 12,
  stack: [
    { name: 'Java', count: 75 },
    { name: '数据库', count: 26 },
    { name: 'Redis', count: 24 },
    { name: '设计模式', count: 24 },
    { name: 'Spring Boot', count: 21 },
    { name: 'Linux', count: 15 },
    { name: '性能优化', count: 14 },
    { name: '并发编程', count: 14 },
    { name: 'Docker', count: 13 },
    { name: '系统管理', count: 13 },
  ],
  generatedAt: '2026-11-01T00:00:00.000Z',
  source: 'fallback',
  publicRepos: 16,
}

/** 数字必须是正整数，stack 必须是 {name, count} 数组 —— 结构不对就当没抓到 */
function validate(data) {
  if (!data || typeof data !== 'object') return '不是对象'
  for (const key of ['posts', 'categories', 'tags', 'archivePages']) {
    const value = data[key]
    // 0 视为无效：这个站常年上百篇笔记，任何一项为 0 都是数据不完整
    if (!Number.isInteger(value) || value <= 0) return `${key} 不是正整数：${String(value)}`
  }
  if (!Array.isArray(data.stack) || data.stack.length === 0) return 'stack 不是非空数组'
  const badItem = data.stack.find(
    (item) => !item || typeof item.name !== 'string' || !Number.isInteger(item.count) || item.count <= 0,
  )
  if (badItem) return 'stack 里有非法条目'
  if (typeof data.generatedAt !== 'string' || Number.isNaN(Date.parse(data.generatedAt))) {
    return `generatedAt 不是合法时间：${String(data.generatedAt)}`
  }
  // 明显不合理的值说明博客那边口径变了，宁可不用
  if (data.posts > 100_000 || data.stack.length > 50) return '数值超出合理范围'
  // publicRepos 是后加的字段，老缓存里没有 —— 有就校验，没有不算错
  if (data.publicRepos !== undefined) {
    if (!Number.isInteger(data.publicRepos) || data.publicRepos <= 0) {
      return `publicRepos 不是正整数：${String(data.publicRepos)}`
    }
    if (data.publicRepos > 10_000) return 'publicRepos 超出合理范围'
  }
  return null
}

async function fetchOnce() {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const response = await fetch(SOURCE, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': 'lucky845-home-build' },
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 抓 GitHub 公开仓库列表，数出「非 fork 且非 archived」的仓库数。
 *
 * 为什么不直接信 /users/:login 里的 public_repos：那个字段把 fork 也统计进去，
 * 跟主页上「公开项目」的口径（手写时代对得上的是 14 / 15）不一致。
 * 抓列表自己数，口径才能和数字对上。
 *
 * 分页：per_page=100 一次就够（lucky845 目前 20 个仓库），
 * 如果将来超过 100 个会被截断——所以这里加了「返回数组长度 == 100 就抛错」的防呆。
 */
async function fetchPublicRepos() {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'lucky845-home-build' }
  if (GITHUB_TOKEN) headers.authorization = `Bearer ${GITHUB_TOKEN}`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  let response
  try {
    response = await fetch(GITHUB_REPOS, { headers, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok) throw new Error(`GitHub API HTTP ${response.status}`)
  const repos = await response.json()
  if (!Array.isArray(repos)) throw new Error('GitHub 返回的不是数组')
  if (repos.length === 100) throw new Error('仓库列表被截断（100 条上限），需要分页')

  const count = repos.filter((repo) => repo && !repo.fork && !repo.archived).length
  if (!Number.isInteger(count) || count <= 0) throw new Error(`数出来的仓库数不合法：${String(count)}`)
  return count
}

/** 拿不到就退回缓存值 / 兜底值 —— 不影响博客那部分数字 */
function publicReposFromCache(cached) {
  if (cached && Number.isInteger(cached.publicRepos) && cached.publicRepos > 0) return cached.publicRepos
  return null
}

async function readCached() {
  try {
    const data = JSON.parse(await readFile(target, 'utf8'))
    return validate(data) ? null : data
  } catch {
    return null
  }
}

async function write(data) {
  await writeFile(target, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

function report(tag, data) {
  console.log(
    `[stats] ${tag}：${data.posts} 篇 / ${data.categories} 分类 / ${data.tags} 标签 / ${data.archivePages} 归档页` +
      (data.publicRepos ? ` / ${data.publicRepos} 个公开项目` : ''),
  )
}

async function main() {
  let lastError = ''
  let data = null

  for (let attempt = 1; attempt <= RETRIES + 1; attempt += 1) {
    try {
      data = await fetchOnce()
      const problem = validate(data)
      if (problem) throw new Error(`返回结构不对：${problem}`)

      data.source = SOURCE
      data.fetchedAt = new Date().toISOString()
      report('已同步', data)
      break
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      data = null
      if (attempt <= RETRIES) {
        const wait = attempt * 1500
        console.warn(`[stats] 第 ${attempt} 次失败（${lastError}），${wait}ms 后重试`)
        await new Promise((done) => setTimeout(done, wait))
      }
    }
  }

  const cached = await readCached()
  if (!data) {
    if (cached) {
      console.warn(`[stats] 抓取失败（${lastError}），沿用上次缓存：${cached.generatedAt}`)
      report('缓存数字', cached)
      data = cached
    } else {
      data = { ...FALLBACK }
      console.warn(`[stats] 抓取失败（${lastError}），且没有可用缓存，已写入兜底常量`)
      console.warn('[stats] 这一轮构建继续，不会因为博客不可达而中断部署')
      report('兜底数字', data)
    }
  }

  // ---- 公开项目数：独立于博客统计，失败不拖累上面那部分 ----
  // 和博客那边一样重试 3 次（1.5s / 3s 退避）：GitHub 偶发 5xx 一次不该就退到旧值。
  let reposError = ''
  let reposOk = false
  for (let attempt = 1; attempt <= RETRIES + 1; attempt += 1) {
    try {
      data.publicRepos = await fetchPublicRepos()
      reposOk = true
      console.log(`[stats] 公开项目：${data.publicRepos} 个（GitHub 公开仓库，非 fork 非 archived）`)
      break
    } catch (error) {
      reposError = error instanceof Error ? error.message : String(error)
      if (attempt <= RETRIES) {
        const wait = attempt * 1500
        console.warn(`[stats] 公开项目第 ${attempt} 次失败（${reposError}），${wait}ms 后重试`)
        await new Promise((done) => setTimeout(done, wait))
      }
    }
  }
  if (!reposOk) {
    const fallback = publicReposFromCache(cached) ?? FALLBACK.publicRepos
    console.warn(`[stats] 公开项目抓取失败（${reposError}），沿用上次的值：${fallback}`)
    data.publicRepos = fallback
  }

  await write(data)
}

main().catch((error) => {
  // 走到这说明是脚本自身的 bug，同样不该让部署挂掉
  console.warn('[stats] 脚本异常，跳过统计同步：', error)
})
