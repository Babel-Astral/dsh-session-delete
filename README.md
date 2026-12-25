# dsh-session-delete

[中文](README.zh.md) | English

Adds a **Delete session** row to each session's "..." menu in the DSH sidebar. After a confirmation
it **really deletes** the session — like the DeepSeek web UI — instead of only hiding it from the list.

## Why this exists

DSH's built-in session action is only **archive**: it adds an id to `global.archivedSessionIds` and
hides the row. The log file, projection cache and workspace accounting are all still there — disk
usage does not change.

There is no API to delete for real: the session persistence layer `ctx.sessionPersistence` is
read-only (`create` / `open` / `stat` / `list`), and neither `sessionController` nor
`workspaceController` has a delete. So this plugin does it itself — and only the Host can: the
browser can neither read the session directory nor delete files.

## Install

The DSH install command passes its arguments **straight through to pnpm**
(`dsh plugin --profile <name> <pnpm args...>`), so `add` / `remove` / `why` are pnpm subcommands.
After installing, DSH runs `reconcile` and adds the new package to `dsh.profile.bundles` if it has
`dsh.bundle` metadata — you do **not** edit the manifest by hand.

Two prerequisites are easy to trip over:

- **`dsh` is usually not on PATH.** Use the launcher in the install directory: on Windows
  `E:\deepseek\resources\runtime\cli\bin\dsh.cmd`, on macOS/Linux the CLI entry shipped with the app.
- **DSH must be fully quit first.** `desktop` is a profile the app reserves exclusively; the CLI takes
  a file lock on the profile's `package.json` and refuses/waits while the app still holds it
  (default 120 s).

```powershell
$dsh = "E:\deepseek\resources\runtime\cli\bin\dsh.cmd"

# from a local directory (most convenient while developing: pnpm installs it as a link)
& $dsh plugin --profile desktop add "E:\path\to\dsh-session-delete"

# from a tarball — note the relative path is relative to YOUR current directory, not the profile
& $dsh plugin --profile desktop add "E:\path\to\dsh-session-delete-1.0.0.tgz"

# from GitHub
& $dsh plugin --profile desktop add github:chiyuhan59-debug/dsh-session-delete
```

If the git package has a `prepare` script, pnpm blocks the build and asks you to add the key it
prints to `allowBuilds` in the profile's `pnpm-workspace.yaml`. This plugin is hand-written
JavaScript with no build step, so that does not apply.

Restart DSH afterwards. And a note: `dsh plugin --help` does not print help, it just errors with
`required option '--profile <name>' not specified` — `--profile` is mandatory for this subcommand.

## Usage

Hover a session in the sidebar → click "..." → the last row is **Delete session** (after Archive) →
in the confirm dialog click **Delete** again.

## What a delete actually removes

A single delete clears four things; missing one would leave the state inconsistent:

| Location | Content |
| --- | --- |
| `$DSH_HOME/sessions/<project dir>/<session id>/` | the session log (`session.v4.jsonl.zstd`) and the whole directory |
| `$DSH_HOME/storages/session_projcache/sessions/<session id>.json` | projection cache |
| `workspaces[<wsId>].sessionIds` inside `storages/workspace.json` | workspace accounting |
| `global.archivedSessionIds` / `pinnedSessionIds` in `storages/workspace.json` | archive and pin marks |

The third item is **not** done by editing `workspace.json` directly: the registry holds its own
in-memory snapshot, and hand-editing the file either gets overwritten by the next write or tears
memory and disk apart. So it goes through the registry's own write path:
`workspaceRegistry.get(id).detachSession(sessionId)` — which persists through the storage domain's
write chain and refreshes the memory snapshot.

## Safety boundaries

Deleting is irreversible, so there are three gates:

**Refuse running sessions.** It uses DSH's own activity cascade `workspace/session-activity` — the
same basis as `archiveSession`. Picking another signal (like "this session is in memory") would
misread "the user just clicked it" as "running", and the delete would refuse to work exactly when
it is needed. That check returns 409, and the UI shows a separate message: stop this answer first.

**The id must be safe to use as a path segment.** Only `[A-Za-z0-9][A-Za-z0-9._-]{0,199}` is
accepted, and any value containing `..` is additionally excluded — the regex allows `.` on its own,
and the id becomes part of a path. Tests cover `../evil`, `a/b`, `a\b`, empty, over-long and
non-string values.

**The directory to delete must be inside the sessions root.** After `resolve()`, prefixes are
compared — the second gate. The lookup matches by **directory name** instead of re-implementing the
session id escape rules: escaping is an internal detail of the storage backend and changes across
versions; "directory name is the session id" necessarily holds when escaping is the identity on the
safe character set, and a recursive search still finds it if a layout ever gains a level.

The endpoint also carries DSH's trust fence (`connection.requestRejection`) — only authenticated
local clients can call it.

## Implementation notes

**How the menu row gets in.** `sidebar.workspaces.session.menu.item` is a list slot and already
holds four shipped rows: pin (100) / rename (200) / fork (300) / archive (400). This plugin uses
`order: 500`, after Archive — delete is the only irreversible action in the group and belongs last.
The row renders as a `<button role="menuitem">`, so the list's keyboard walk and focus restoration
pick it up automatically (that logic reads the DOM).

**Why the confirm dialog is a full-frame overlay.** The menu unmounts the instant the item is
clicked, so the dialog has to live outside the menu — it registers into `shell.overlay`. The menu
item and the overlay hang off two different slot subtrees with no shared React ancestor, so they are
wired with a tiny module-level subscriber rather than a React context.

**`useMenuOpenState` comes from the slot owner's inject**, not from this plugin: ui-workspace gives
it to the slot declaration through `inject.hooks`, and every entry receives it. The component calls
it exactly once (the condition is constant across the component's lifetime, so hook order is stable).

## Compatibility

- DSH client plugin (`dsh.client.platform = "web"`); Host half has zero runtime deps, Node ≥ 20.
- Depends on `detachSession` on the `workspaceRegistry` entity. That method is not on the public
  method table, so the call is guarded: if it is missing, skip the accounting cleanup and log a line —
  the files are already gone (the registry's `sessionIds` getter filters by session file path, so a
  rebuilt index drops it too; two layers of belt and braces).

## License

MIT.
