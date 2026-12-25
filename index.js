/**
 * dsh-session-delete — Host half.
 *
 * 为什么需要一个插件来做这件事：DSH 的会话只有「归档」（archive），没有「删除」。
 * 归档只是把 id 记进 `global.archivedSessionIds`，日志文件、投影缓存、工作区登记
 * 全都留在原地 —— 界面上看不见了，磁盘上一点没少。想真正删掉，得自己动手，
 * 而这件事只有 Host 能做：浏览器读不到会话目录，也没有删除文件的权限。
 *
 * 删除一个会话要同时清掉四样东西，少一样都会留下不一致：
 *   1. 会话日志目录  $DSH_HOME/sessions/<项目目录>/<会话 id>/
 *   2. 投影缓存      $DSH_HOME/storages/session_projcache/sessions/<会话 id>.json
 *   3. 工作区登记    `workspaces[<wsId>].sessionIds` 里的那一项
 *   4. 归档标记      `global.archivedSessionIds` 里的那一项
 *
 * 第 3 项不能靠直接改 workspace.json 完成：注册表在内存里持有状态，手改文件要么
 * 被下一次写入覆盖，要么把内存与磁盘的状态撕开。所以走注册表自己的写路径 ——
 * `workspaceRegistry.get(id).detachSession(sessionId)`，它会经由 storage domain 的
 * 写链落盘并刷新内存快照。
 *
 * 刻意零运行时依赖：插件以 link:/file: 安装时 import 是从它自己的真实目录解析的，
 * 一个只存在于 DSH 安装目录里的包会 ERR_MODULE_NOT_FOUND 并把整个 profile 拖下水。
 *
 * @module dsh-session-delete
 */

import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

/** 路由命名空间。绝对路径，HTTP 与 Electron IPC 桥下都是同一个字符串。 */
const ROUTE_BASE = '/dsh-session-delete'
const DELETE_ROUTE = `${ROUTE_BASE}/delete`
const STATUS_ROUTE = `${ROUTE_BASE}/status`

/**
 * 允许的会话 id 形状。
 *
 * 真实的会话 id 形如 `session-0932c368-6520-431c-a808-a6025009f784`，只含
 * `[a-z0-9-]`；这里放宽到常见的安全字符集，并**额外**排除 `.` 的连续出现 ——
 * 正则本身允许 `.`，但 id 会成为路径的一段，`..` 必须挡在门外。
 */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/** 递归搜索会话目录的最大深度（`sessions/<项目>/<id>` 是两层，留一层余量）。 */
const MAX_SCAN_DEPTH = 3

/**
 * 判断一个字符串能否安全地当作路径段使用。
 * @param id - 待校验的会话 id。
 * @returns 合法时为 true。
 */
export function isSafeSessionId(id) {
  return typeof id === 'string' && id.length > 0 && SAFE_SESSION_ID.test(id) && !id.includes('..')
}

/**
 * 在会话根目录下找出所有属于该会话的目录。
 *
 * 刻意按**目录名**匹配而不是自己实现会话 id 的路径转义规则：转义是存储后端的
 * 内部实现（`dsh-session-persistence-jsonl` 的 format 模块），它会随版本变化，
 * 而「目录名就是会话 id」这一点在转义对安全字符集是恒等的时候必然成立。
 * 即使将来布局多加一层，递归也能找到。
 *
 * @param sessionsRoot - `$DSH_HOME/sessions` 绝对路径。
 * @param sessionId - 已校验过的会话 id。
 * @returns 命中的绝对目录路径列表（通常 0 或 1 个）。
 */
export function findSessionDirs(sessionsRoot, sessionId) {
  const found = []
  const walk = (dir, depth) => {
    if (depth > MAX_SCAN_DEPTH) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const child = join(dir, entry.name)
      if (entry.name === sessionId) {
        found.push(child)
        // 同名目录不会嵌套，找到即不再往下钻这个分支。
        continue
      }
      walk(child, depth + 1)
    }
  }
  walk(sessionsRoot, 1)
  return found
}

/**
 * 统计一个目录的字节数，用于回报「释放了多少空间」。
 * @param dir - 绝对目录路径。
 * @returns 字节数；读取失败的部分按 0 计。
 */
function directoryBytes(dir) {
  let total = 0
  const walk = (current) => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const child = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(child)
        continue
      }
      try {
        total += statSync(child).size
      } catch { /* 读不到的条目不计入，统计是尽力而为 */ }
    }
  }
  walk(dir)
  return total
}

/**
 * 删除一个目录树。
 * @param dir - 绝对目录路径。
 * @throws 当目录存在却删不掉时（例如日志正被写入方持有）。
 */
function removeTree(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}

/**
 * 会话是否有正在进行的工作。
 *
 * 用 DSH 自己的活跃度瀑布，和 `archiveSession` 的判断依据完全一致 —— 拿别的
 * 信号（比如「这个会话在内存里」）会把「用户刚点开看过」误判成「正在运行」，
 * 那样删除功能就会在最需要它的时候拒绝工作。
 *
 * @param ctx - 插件上下文。
 * @param sessionId - 会话 id。
 * @returns 报告了活动的提供方描述列表；空数组表示空闲。
 */
async function sessionActivity(ctx, sessionId) {
  try {
    if (typeof ctx.waterfall !== 'function') return []
    const activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
    return Array.isArray(activity) ? activity : []
  } catch (error) {
    // 活跃度判断本身出问题，不该把删除一并堵死：记一笔，按空闲处理。
    ctx.logger?.warn?.(`dsh-session-delete: 活跃度检查失败（${error?.message ?? error}），按空闲处理`)
    return []
  }
}

/**
 * 把会话从工作区登记里摘掉。
 *
 * `detachSession` 不在 `workspaceRegistry` 的公开方法表上，它是 Workspace 实体的
 * 方法，所以这里逐层防御：类上没有这个方法就跳过（日志记账），不影响文件已经删掉
 * 这个事实。注册表的 `sessionIds` getter 会按会话文件路径过滤，文件没了之后
 * 下一次重建索引也会把它甩掉，两重保险。
 *
 * @param ctx - 插件上下文。
 * @param sessionId - 会话 id。
 * @returns 被摘除登记的工作区 id 列表。
 */
async function detachFromWorkspaces(ctx, sessionId) {
  const detached = []
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined || typeof registry.list !== 'function') return detached
  let workspaces
  try {
    workspaces = registry.list()
  } catch (error) {
    ctx.logger?.warn?.(`dsh-session-delete: 读取工作区注册表失败（${error?.message ?? error}）`)
    return detached
  }
  for (const workspace of workspaces) {
    let member = false
    try {
      member = Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)
    } catch {
      member = false
    }
    if (!member) continue
    try {
      const entity = typeof registry.get === 'function' ? registry.get(workspace.id) : undefined
      if (entity === undefined || typeof entity.detachSession !== 'function') {
        ctx.logger?.warn?.(`dsh-session-delete: 工作区 ${workspace.id} 没有 detachSession，跳过登记清理`)
        continue
      }
      await entity.detachSession(sessionId)
      detached.push(workspace.id)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-session-delete: 从工作区 ${workspace.id} 摘除失败（${error?.message ?? error}）`)
    }
  }
  return detached
}

/**
 * 清掉归档与固定标记。
 *
 * 文件都删了，归档集合里再留一个 id 只会让「已归档」列表里挂着一个打不开的幽灵。
 * 这两步都是幂等的（不在集合里就什么都不做），失败也不影响删除本身。
 *
 * @param ctx - 插件上下文。
 * @param sessionId - 会话 id。
 */
async function clearMarks(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return
  for (const [method, label] of [['unarchiveSession', '归档'], ['unpinSession', '固定']]) {
    if (typeof registry[method] !== 'function') continue
    try {
      await registry[method](sessionId)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-session-delete: 清除${label}标记失败（${error?.message ?? error}）`)
    }
  }
}

/**
 * 读一个带上限的 JSON 请求体。
 * @param req - HTTP 请求。
 * @param limit - 接受的最大字节数。
 * @returns 解析结果，缺失/超限/非法 JSON 时为 undefined。
 */
function readJsonBody(req, limit) {
  return new Promise((resolveBody) => {
    const chunks = []
    let size = 0
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolveBody(value)
    }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        finish(undefined)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        finish(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        finish(undefined)
      }
    })
    req.on('error', () => finish(undefined))
  })
}

/** @returns 一个 JSON 响应。 */
function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(payload))
}

/**
 * 执行一次真正的删除。
 *
 * 顺序是有意的：先确认能删（活跃度），再删文件，最后改登记。反过来的话，一旦
 * 文件删不掉（Windows 上日志被写入方持有会 EBUSY），登记已经摘了，就留下一个
 * 谁也看不见、却还占着磁盘的孤儿。
 *
 * @param ctx - 插件上下文。
 * @param paths - `{ sessionsRoot, projectionCacheRoot }` 绝对路径。
 * @param sessionId - 会话 id。
 * @returns 一份结果描述，`ok` 表示会话日志确实已被移除。
 */
export async function deleteSession(ctx, paths, sessionId) {
  if (!isSafeSessionId(sessionId)) return { ok: false, error: 'invalid-session-id' }

  const activity = await sessionActivity(ctx, sessionId)
  if (activity.length > 0) return { ok: false, error: 'session-active', activity }

  const dirs = findSessionDirs(paths.sessionsRoot, sessionId)
  if (dirs.length === 0) {
    // 文件本就不在，但登记里可能还有它 —— 照着摘干净，让这次调用有个有用的结果。
    const detached = await detachFromWorkspaces(ctx, sessionId)
    await clearMarks(ctx, sessionId)
    return { ok: false, error: 'not-found', detached, removedDirs: [] }
  }

  const warnings = []
  let freed = 0
  const removedDirs = []
  for (const dir of dirs) {
    // 再确认一次：待删目录必须在会话根目录之内。前面已校验 id 不含路径分隔符，
    // 这里是第二道闸，防止任何形式的路径逃逸。
    const inside = resolve(dir).startsWith(resolve(paths.sessionsRoot) + sep)
    if (!inside) {
      warnings.push(`跳过越界路径：${dir}`)
      continue
    }
    const bytes = directoryBytes(dir)
    try {
      removeTree(dir)
    } catch (error) {
      return { ok: false, error: 'remove-failed', message: String(error?.message ?? error), removedDirs }
    }
    if (existsSync(dir)) return { ok: false, error: 'remove-failed', message: '目录删除后仍然存在', removedDirs }
    freed += bytes
    removedDirs.push(dir)
  }

  // 投影缓存：按 <sessionId>.json 命名，缺失即跳过。
  const cacheFile = join(paths.projectionCacheRoot, `${sessionId}.json`)
  if (existsSync(cacheFile)) {
    try {
      removeTree(cacheFile)
    } catch (error) {
      warnings.push(`投影缓存未删除：${error?.message ?? error}`)
    }
  }

  const detached = await detachFromWorkspaces(ctx, sessionId)
  await clearMarks(ctx, sessionId)

  return { ok: true, sessionId, removedDirs, freedBytes: freed, detached, warnings }
}

/**
 * 挂载会话删除插件。
 *
 * 路由表是唯一的写入点；每个注册都随插件 fiber 一起销毁，所以 HMR 重载或换
 * profile 不会留下孤儿路由。
 *
 * @param ctx - 插件上下文。
 */
export function apply(ctx) {
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const paths = {
    sessionsRoot: join(dshHome, 'sessions'),
    projectionCacheRoot: join(dshHome, 'storages', 'session_projcache', 'sessions'),
  }

  ctx.inject(['webServer'], (scoped) => {
    /**
     * 信任围栏：只接受本机已认证的客户端。
     *
     * 这个接口会删文件，所以它比只读接口更需要这道闸 —— 任何能到达端口的进程
     * 都不该能删掉用户的会话。
     */
    const guard = (req, res) => {
      let connection
      try {
        connection = scoped.get('connection')
      } catch {
        connection = undefined
      }
      if (connection === undefined || typeof connection.requestRejection !== 'function') return false
      const rejection = connection.requestRejection(req)
      if (rejection === undefined) return false
      res.writeHead(rejection)
      res.end()
      return true
    }

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: STATUS_ROUTE,
      handler: (req, res) => {
        if (guard(req, res)) return
        sendJson(res, 200, {
          version: 1,
          sessionsRoot: paths.sessionsRoot,
          sessionsRootExists: existsSync(paths.sessionsRoot),
        })
      },
    }))

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: DELETE_ROUTE,
      handler: async (req, res) => {
        if (guard(req, res)) return
        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST' })
          res.end()
          return
        }
        const body = await readJsonBody(req, 8 * 1024)
        if (body === undefined || body === null || typeof body !== 'object' || typeof body.sessionId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'invalid-body' })
          return
        }
        let result
        try {
          result = await deleteSession(ctx, paths, body.sessionId.trim())
        } catch (error) {
          ctx.logger?.warn?.(`dsh-session-delete: 删除失败（${error?.message ?? error}）`)
          sendJson(res, 500, { ok: false, error: 'internal', message: String(error?.message ?? error) })
          return
        }
        // 活跃与会话不存在都是「客户端该看懂并给出不同提示」的结果，所以用 409/404
        // 而不是 200 —— 让调用方不必解析 body 里的字符串去做分支。
        if (result.ok !== true) {
          const status = result.error === 'session-active' ? 409 : result.error === 'not-found' ? 404 : 400
          sendJson(res, status, result)
          return
        }
        ctx.logger?.info?.(`dsh-session-delete: 已删除 ${body.sessionId}`)
        sendJson(res, 200, result)
      },
    }))
  })
}
