# dsh-session-delete

[English](README.md) | 中文

在 DSH 侧边栏的会话「...」菜单里加一行**删除会话**，二次确认后把这个会话**真正删掉**——像网页版 DeepSeek 那样，而不是只从列表里藏起来。

## 为什么要单独做这个

DSH 自带的会话操作只有 **归档（archive）**。归档做的是这件事：把一个 id 记进 `global.archivedSessionIds`，界面上不再显示它。日志文件、投影缓存、工作区登记**一件都没少**，磁盘占用原封不动。

想真正删掉，目前没有 API 可用——会话持久层 `ctx.sessionPersistence` 是只读的（`create` / `open` / `stat` / `list`），`sessionController` 和 `workspaceController` 都没有 delete。所以这个插件自己动手，而这件事只有 Host 能做：浏览器既读不到会话目录，也没有删文件的权限。

## 安装

DSH 的安装命令是把参数**原样转交给 pnpm** 的：`dsh plugin --profile <name> <pnpm 参数...>`，所以 `add`、`remove`、`why` 都是 pnpm 的子命令。装完之后 DSH 会跑一次 `reconcile`，把带 `dsh.bundle` 元数据的新包补进 `dsh.profile.bundles` —— 这一步**不需要**手动改清单。

两个前提容易踩空：

- **`dsh` 一般不在 PATH 上。** 用安装目录里的启动器：Windows 是
  `E:\deepseek\resources\runtime\cli\bin\dsh.cmd`，macOS/Linux 用应用自带的 CLI 入口。
- **必须先完全退出 DSH。** `desktop` 是应用独占保留的 profile，CLI 会先对 profile 的 `package.json` 加文件锁，并在应用仍持有它时拒绝 / 等待（默认等 120 秒）。应用运行中执行会失败。

```powershell
$dsh = "E:\deepseek\resources\runtime\cli\bin\dsh.cmd"

# 从本地目录（开发时最方便，pnpm 会把它作为链接依赖装上）
& $dsh plugin --profile desktop add "E:\path\to\dsh-session-delete"

# 从 tarball —— 注意相对路径是相对「执行命令时的当前目录」，不是 profile 目录
& $dsh plugin --profile desktop add "E:\path\to\dsh-session-delete-1.0.0.tgz"

# 从 GitHub（需要先把包推上去，<owner> 换成你的用户名）
& $dsh plugin --profile desktop add github:chiyuhan59-debug/dsh-session-delete
```

第 3 条如果是带 `prepare` 脚本的 git 包，pnpm 会拦下构建脚本并要求把 pnpm 打印的那个 key 加进 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds`。本插件是纯手写 JavaScript、没有构建步骤，所以不涉及。

装完重新启动 DSH。顺带一提：`dsh plugin --help` 不会打印帮助，而是直接报 `required option '--profile <name>' not specified` —— 这个子命令的 `--profile` 是必填项，`--help` 也绕不过去。

## 使用

侧边栏里把鼠标移到某个会话上 → 点「...」→ 菜单最下面一行是**删除会话**（在「归档」之后）→ 确认框里再点一次**删除**。

## 删除到底删了什么

一次删除会同时清掉四样东西，少一样都会留下不一致：

| 位置 | 内容 |
| --- | --- |
| `$DSH_HOME/sessions/<项目目录>/<会话 id>/` | 会话日志（`session.v4.jsonl.zstd`）与整个目录 |
| `$DSH_HOME/storages/session_projcache/sessions/<会话 id>.json` | 投影缓存 |
| `storages/workspace.json` 的 `workspaces[<wsId>].sessionIds` | 工作区登记 |
| `storages/workspace.json` 的 `global.archivedSessionIds` / `pinnedSessionIds` | 归档与固定标记 |

第三项**不是**靠直接改 `workspace.json` 完成的。注册表在内存里持有自己的快照，手改文件要么被下一次写入覆盖，要么让内存和磁盘的状态撕开。所以走注册表自己的写路径：`workspaceRegistry.get(id).detachSession(sessionId)`——它经由 storage domain 的写链落盘并刷新内存快照。

## 安全边界

删除不可逆，所以有三道闸：

**拒绝正在运行的会话。** 用 DSH 自己的活跃度瀑布 `workspace/session-activity` 判断，和 `archiveSession` 的依据完全一致。挑别的信号（比如「这个会话在内存里」）会把「用户刚点开看过」误判成「正在运行」，那样删除功能会在最需要它的时候拒绝工作。这个判断返回 409，界面用单独一段文案说明「先停止这次回答」。

**id 必须能安全地当路径段用。** 只接受 `[A-Za-z0-9][A-Za-z0-9._-]{0,199}`，并额外排除含 `..` 的取值——正则本身允许 `.`，而 id 会成为路径的一段。测试覆盖了 `../evil`、`a/b`、`a\b`、空串、超长、非字符串等情况。

**待删目录必须落在会话根目录之内。** 删除前用 `resolve()` 后比对前缀，这是第二道闸。定位方式是按**目录名**匹配而不是自己实现会话 id 的路径转义规则——转义是存储后端的内部细节，会随版本变化；「目录名就是会话 id」在转义对安全字符集是恒等的时候必然成立，而且布局将来多加一层，递归搜索也能找到。

接口本身还带 DSH 的信任围栏（`connection.requestRejection`），只有本机已认证的客户端能调用。

## 实现要点

**菜单行怎么加进去。** `sidebar.workspaces.session.menu.item` 是个 list slot，官方已经在里面放了 pin(100) / rename(200) / fork(300) / archive(400) 四行。本插件用 `order: 500` 排在归档之后——删除是这一组里唯一不可撤销的动作，放在末尾是它该在的位置。行渲染成 `role="menuitem"` 的 `<button>`，这样列表的键盘走查和焦点归位会自动把它算进去（那套逻辑读的是 DOM）。

**为什么确认框是整帧浮层。** 点菜单项的瞬间菜单就卸载了，确认框必须活在菜单之外，所以它注册到 `shell.overlay`。菜单项和浮层分别挂在两棵不同的 slot 子树上，没有共同的 React 祖先，因此用一个模块级的极小订阅器把它们接起来，而不是 React context。

**`useMenuOpenState` 是 slot 属主注入的**，不是本插件提供的：ui-workspace 在声明这个 slot 时通过 `inject.hooks` 给了它，所有条目自动拿到。组件里只调用一次（条件在生命周期内恒定，hook 顺序不会变）。

## 兼容性

- DSH 客户端插件（`dsh.client.platform = "web"`），Host 半零运行时依赖，Node ≥ 20。
- 依赖 `workspaceRegistry` 实体的 `detachSession`。这个方法不在公开方法表上，所以调用处做了存在性检查：拿不到就跳过登记清理并记一条日志，不影响文件已被删除这个事实（注册表的 `sessionIds` getter 会按会话文件路径过滤，文件没了之后重建索引也会把它甩掉，两重保险）。

## 许可

MIT。
