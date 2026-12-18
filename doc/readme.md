# Cursor Session Explorer

Cursor Session Explorer is a Windows-first Cursor extension that builds a machine-wide, read-only view of local Cursor workspaces, sessions, and plans.

The Activity Bar container is split into two vertically stacked tree panes:

```text
Live Workspaces
└── C:\dev\SessionExtension                (current workspace)
    ├── ● Session five                     Agent · Claude Opus · 2 subagents
    │   ├── 🤖 Inspect catalog              explore · Claude Sonnet
    │   └── 🤖 Verify Cursor APIs           cursor-guide · Claude Sonnet
    └── Extension implementation plan

Other Workspaces
├── C:\Conferences\2026_CLItools
│   ├── 2026_CLItools                      (workspace)
│   │   ├── ● Session one
│   │   ├── ● Session two
│   │   └── Plan created by Session one
│   ├── Code                               (nested workspace)
│   │   └── ● Session three
│   └── Dumps                              (nested workspace)
│       └── ● Session four
└── Unassigned Plans
    └── Plan whose owner cannot be proven
```

`Live Workspaces` contains workspaces reported by at least one tracked Cursor window, including an open workspace that has no discovered sessions yet. `Other Workspaces` contains the remaining catalog plus unassigned plans. The current blue workspace and its filesystem ancestors default to expanded:

```text
C:\
└── dev
    └── SessionExtension                   (workspace)
        ├── ● Session five
        └── Extension implementation plan
```

Workspace paths are inserted into a filesystem folder trie, matching the SessionViewer WPF behavior. Shared parent directories become folder nodes, and chains containing only one child are compacted. When a path is both a workspace and the parent of nested workspaces, a folder node contains the workspace itself beside its nested workspaces.

Main sessions and plans remain siblings under the actual workspace node. Cursor subagent sessions are retained but nested beneath their parent session instead of appearing as unrelated top-level chats. A bound plan still records its owning Composer session and shows that session in its description and tooltip.

## Main features

- Discovers Cursor IDE sessions from the local JSONL transcript and SQLite stores.
- Identifies Cursor subagents, nests them under their parent session, and shows their type with a robot icon.
- Opens complete session metadata in a persistent, scrollable Markdown details tab.
- Projects workspaces through their real filesystem hierarchy, including compact folder chains and nested workspaces.
- Separates tracked live workspaces from all other workspaces in two tree panes.
- Discovers `*.plan.md` files and conservatively correlates them with their creating sessions.
- Switches to a tracked Cursor window that already has a workspace open.
- Opens a workspace in a separate Cursor window.
- Opens a session's workspace in a separate Cursor window and attempts to resume that IDE Composer.
- Opens a plan in the editor.
- Tracks the workspace and current Composer of every Cursor window in which this extension is active.
- Elects one Cursor window to scan the machine and shares its catalog with all other windows.
- Watches Cursor's files and refreshes automatically, with a periodic recovery scan.

## Status colors

Session nodes use the same basic lifecycle-dot palette as HarnessSpy:

- Green (`#2ECC71`): the Composer session is live in a tracked Cursor window.
- Orange (`#E67E22`): session detection completed and no tracked or untracked window can account for the session.
- Amber outlined circle (or amber robot): Cursor persisted this session as selected, but no tracked window confirms it is currently open.
- Gray: lifecycle cannot be determined safely and there is no persisted selection hint, for example because another Cursor window is not running the extension or a detection API is unavailable.

The dot is reserved for lifecycle. Workspace location is a separate visual dimension:

- Blue folder: this workspace is open in the current Cursor window.
- Purple folder: this workspace is open in another tracked Cursor window.
- Normal folder color: no tracked window has the workspace open.

Main sessions keep the lifecycle dot. Subagents use a robot icon. An unconfirmed persisted selection uses the amber selection-hint color and an outlined circle for main sessions; its tooltip still reports lifecycle `unknown`. Descriptions include available mode, model, relative activity time, child-subagent count, and text such as `current session`, `another window`, or `selected (unconfirmed)`. Native tree hovers are intentionally compact because Cursor does not expose a sticky-hover API for extension tree items. Clicking a session—or its information action—opens a persistent, scrollable Markdown tab with subagent type and parent, model, mode, workspace, creation and activity times, every transcript path, plan activity, catalog provenance, store-selection state, and lifecycle evidence. This avoids relying on color alone and avoids making a stale SQLite selection look like a live session.

## Architecture

The extension has two cooperating parts in every Cursor window:

1. A per-window presence agent.
2. A machine-wide catalog service run by one elected leader for each compatible catalog schema.

```text
                    one compatible v2 leader
Cursor JSONL ───────┐
Cursor plans ───────┼──> catalog readers ──> merge/bind ──> catalog-v2.json
Cursor SQLite/WAL ──┘                                           │
                                                                │
                                     all extension windows <────┘
                                               │
                                               v
                                        tree providers

Every window ──> heartbeat file ──> presence registry ──> colored nodes
             └─> named pipe <──── cross-window focus requests
Cursor hooks ──> hook inbox ──────> current Composer detection
```

### Source layout

The main implementation files are:

- `src/extension.ts`: activation, dependency composition, commands, and lifecycle.
- `src/catalog.ts`: parallel source scans, source fallback, merge, plan binding, and immutable snapshots.
- `src/transcripts.ts`: transcript discovery and incremental JSONL parsing.
- `src/sqliteCatalog.ts`: capability-probed, read-only Cursor SQLite reader running in a worker thread.
- `src/plans.ts`: plan markdown parser, structured keys, activity extraction, and conservative binding.
- `src/workspace.ts`: workspace URI/path normalization and Cursor project-folder decoding.
- `src/catalogWatcher.ts`: debounced file watching plus recovery scans.
- `src/presence.ts`: cooperative heartbeats, leader election, and status projection.
- `src/synchronizer.ts`: leader-only scanning and shared snapshot publication.
- `src/cursorCompatibility.ts`: optional internal Cursor commands and hook plugin bridge.
- `src/launchIntent.ts`: cross-window handoff used when resuming a session.
- `src/windowFocus.ts`: authenticated per-instance named pipes used to focus tracked windows.
- `src/windowsNativeFocus.ts`: exact-HWND capture and Windows foreground fallback.
- `native/WindowFocus.cs`: source for the small packaged Win32 helper.
- `src/tree.ts`: workspace/session/plan projection and native Cursor tree items.
- `src/windowsProbe.ts`: conservative `cursor --status` parsing, including extension-host-to-window-title lookup, and the process-presence fallback.

### Folder-tree projection

`src/tree.ts` first groups sessions and plans by normalized workspace key, partitions those groups by tracked-window presence, and projects each pane independently. Every workspace with exactly one absolute root is then inserted one path segment at a time into a case-insensitive trie:

```text
C:\Conferences\2026_CLItools
C:\Conferences\2026_CLItools\Code
C:\Conferences\2026_CLItools\Dumps
```

becomes:

```text
C:\
└── Conferences
    └── 2026_CLItools                 (folder grouping node)
        ├── 2026_CLItools             (workspace node)
        ├── Code                      (workspace node)
        └── Dumps                     (workspace node)
```

The apparently repeated `2026_CLItools` is intentional: that path is both an actual workspace and an ancestor of two other workspaces. Leaf workspaces do not receive a redundant folder wrapper. Pure single-child directory chains are compacted into one label, as in the WPF SessionViewer.

Multi-root, unknown, and no-workspace entries cannot be placed safely in one filesystem path. They remain special top-level workspace nodes, sorted after rooted folders. `Unassigned Plans` remains the final root.

## Cursor data sources

The extension does not require HarnessSpy at runtime. It ports the Cursor-specific discovery behavior into TypeScript.

### Agent transcripts

Transcripts are read under:

```text
%USERPROFILE%\.cursor\projects\<project-key>\agent-transcripts
```

Supported layouts:

```text
agent-transcripts\<session-id>.jsonl

agent-transcripts\<session-id>\<session-id>.jsonl

agent-transcripts\<session-id>\subagents\<child-id>.jsonl
```

When both a legacy flat transcript and a nested main transcript exist for the same project/session pair, the nested transcript wins. Child transcript IDs are attached to the parent session and used to nest the matching SQLite subagent Composer records beneath it.

The parser extracts only what this extension needs:

- first user prompt for a fallback title;
- workspace roots;
- timestamps, model, and mode;
- `CreatePlan` and `UpdatePlan` tool inputs;
- explicit reads/writes/patches involving `*.plan.md`.

Changed transcripts are processed incrementally. The cache remembers the last byte offset, completed-line aggregate, unfinished trailing line, and incomplete-read warnings. When a read exceeds its byte budget the reader samples complete records at both ends and reports the gap. Failed or aborted tool results invalidate matching plan mutations, including when the result arrives in a later append.

### Cursor Desktop SQLite

Databases are opened with Node's built-in `node:sqlite` in read-only mode:

```text
%APPDATA%\Cursor\User\globalStorage\state.vscdb
%APPDATA%\Cursor\User\workspaceStorage\<workspace-id>\state.vscdb
```

Workspace manifests are read from:

```text
%APPDATA%\Cursor\User\workspaceStorage\<workspace-id>\workspace.json
```

Cursor's schema is private and changes over time, so the reader probes capabilities before querying them. It understands these currently observed stores:

- `cursorDiskKV`
  - `composerData:<composer-id>`
- `ItemTable`
  - `composer.composerHeaders`
  - `composer.composerData`
- `composerHeaders`

Values and row counts are bounded by extension settings. A missing column in one table does not prevent reading the others. Malformed values and conflicting row/payload IDs are skipped with warnings.

Workspace manifests are indexed even without an adjacent database. Explicit paths take precedence over a mapped workspace ID, then the database's local manifest. For uncertain placement, the tree can use a unique native ID, normalized project name, tool target, observed directory or prompt path. Inferred workspaces are labeled and used for grouping only, never as the session's resume target. Explicit multi-root workspaces are preserved.

The synchronous SQLite API runs in a worker thread. A large profile therefore does not block the Cursor extension host while databases are scanned.

Composer headers provide session ID, title, timestamps, workspace, model, mode, archive status and conversation presence. The reader probes optional subagent columns and prefers `subagentInfo.parentComposerId` over transcript layout when nesting background agents. Missing parents and cycles do not hide sessions. Side chats stay separate; copied seed turns do not establish plan ownership. Conversation bubbles are not loaded.

### Plan files

Plans are read non-recursively from:

```text
%USERPROFILE%\.cursor\plans\*.plan.md
```

Cursor plan front matter currently contains values such as:

```yaml
---
name: Example plan
overview: Explain and implement the feature
todos:
  - id: implementation
    content: Implement the feature
    status: pending
isProject: false
---
```

The extension computes the same correlation key used by HarnessSpy:

```text
name:<normalized name>
overview:<normalized overview>
todo:<normalized id>=<normalized content>
```

Todo status is excluded because the original `CreatePlan` request does not carry the later completion state.

## Plan-to-session binding

Ownership is inferred from session activity, independently of workspace placement.

Binding follows deliberately conservative rules:

1. Collect successful edits to a unique plan path and `CreatePlan` or `UpdatePlan` requests matching a unique structured key. Reads, deletes and incidental mentions do not establish ownership.
2. If different sessions supplied those signals, mark the owner ambiguous, even if one session edited the exact file.
3. For one owner, an explicit edit is observed evidence; a structured match alone is corroborated evidence.
4. Without a unique owner the plan remains unbound.

A plan is a sibling of sessions in its workspace. For plans without an owner, a leading UUID comment, explicit user prompt reference, Markdown link, inline path or file URI can suggest a workspace. All matching hints must agree. Hover to see the evidence. Plans without a placement appear under `Unassigned Plans`.

The extension never guesses between multiple candidates.

## Keeping the tree synchronized

Synchronization is hybrid: filesystem events provide low latency, while polling and recovery scans provide correctness.

### Leader election

Every active extension window writes:

```text
<extension-global-storage>\instances\<instance-id>.json
```

The heartbeat contains:

- generated instance ID;
- extension-host process ID;
- normalized workspace roots;
- current and last-observed window focus state;
- per-instance focus-pipe endpoint and token;
- current Composer ID and its evidence, when known;
- Cursor/VS Code version;
- extension version and catalog schema version;
- start and update timestamps.

Heartbeats are written every four seconds and expire after fifteen seconds. Leader election first keeps only instances using the same catalog schema, then prefers the newest extension version and finally the oldest live instance as a stable tie-breaker. If the leader disappears or a newer compatible extension window starts, another instance takes over automatically.

Different catalog schemas intentionally form independent cohorts and use different files. An unreloaded legacy window can therefore continue writing `catalog-v1.json` without blocking or overwriting `catalog-v2.json`. Short, harmless split-brain periods are possible while two windows in one cohort first discover one another. Snapshot writes are replace-style and carry the writer ID, writer extension version, and content revision, so readers only see complete JSON documents.

Leader election matters on machines with many Cursor windows: without it, every window would repeatedly scan the same databases and transcripts.

### Filesystem watchers

Only the leader watches Cursor data:

```text
%USERPROFILE%\.cursor\projects
%USERPROFILE%\.cursor\plans
%APPDATA%\Cursor\User\globalStorage
%APPDATA%\Cursor\User\workspaceStorage
```

Relevant events are:

- `.jsonl`
- `.plan.md`
- `state.vscdb`
- `state.vscdb-wal`
- `state.vscdb-shm`
- `workspace.json`

The watcher treats events as invalidation hints, not as authoritative data. A burst is debounced for roughly 400 ms, with a two-second maximum wait so continuous writes cannot postpone refresh forever.

The extension's own global-storage directory is not part of the Cursor catalog watch filter. Heartbeats and snapshots therefore cannot trigger a catalog-refresh loop.

### Refresh pipeline

A normal update flows as follows:

```text
Cursor commits to state.vscdb-wal
  -> watcher marks the catalog dirty
  -> debounce period expires
  -> transcript, SQLite, and plan readers run in parallel
  -> unchanged files are served from source caches
  -> sessions are merged by native Composer identity
  -> plans are rebound conservatively
  -> a revision hash is calculated
  -> catalog-v2.json is atomically replaced
  -> every Cursor window loads the snapshot
  -> TreeDataProvider emits onDidChangeTreeData
```

Stable `TreeItem.id` values preserve expansion and selection across tree refreshes.

On a cold start the leader shows preliminary session batches while scanning. Resume waits for the reconciled catalog. Only the final snapshot is shared with other windows. Subsequent scans keep the previous tree visible. Use **Cancel Cursor Session Discovery** in the leader's view toolbar to stop a scan. Cancellation, timeout and leadership loss discard the preview and do not replace the shared snapshot. Use Refresh to retry.

Incomplete scans report warnings. The reader can retain cached data for unreadable transcripts or missing SQLite entries while still accepting updates from unaffected sources.

### Shared snapshot

The current schema leader writes:

```text
<extension-global-storage>\catalog-v2.json
```

Followers in the same schema cohort read it every two seconds. Machine status and refresh requests are also isolated as `machine-status-v2.json` and `refresh-requests-v2`. The snapshot contains normalized sessions, plans, warnings, revision, generation time, leader ID, schema version, and writer extension version.

The view-level message shows session and plan counts, tracked windows, catalog schema/writer version, conservatively detected untracked windows, warnings, and whether the current instance is the leader.

### Recovery and manual refresh

Filesystem watchers can lose events during sleep, rapid replacement, antivirus activity, or Cursor upgrades. A full recovery scan runs every 60 seconds by default.

The Refresh button works from any window:

- the leader schedules an immediate debounced scan;
- a follower writes a small refresh request;
- the leader consumes that request and publishes a new snapshot.

This preserves the single-scanner design.

A separate Flush command is intentionally unnecessary. Installing a new schema-aware version and reloading even one Cursor window creates or joins its compatible cohort, elects its leader, and performs an initial scan. The existing Refresh button requests a rescan from that cohort without deleting shared state.

## Current and other Cursor windows

There is no supported VS Code extension API that enumerates all Cursor application windows or synchronously returns the selected local IDE Composer.

The extension therefore combines several evidence sources.

### Exact cooperative presence

All windows running this extension publish heartbeats. This provides exact workspace ownership for those windows.

### Switching to a tracked window

Each extension instance listens on a Windows named pipe whose endpoint and per-start token are published in its heartbeat. When a workspace is open in one other tracked window, `Switch to Open Cursor Window` sends a focus request directly to that instance. If several windows have the workspace open, the command first shows a picker with each window's selected session, last-focus time, extension-host PID, and shortened instance ID.

The target instance first capability-probes and, when available, invokes:

```ts
await vscode.commands.executeCommand(
  'workbench.action.focusWindow'
);
```

Cursor 3.19.7 does not expose that command, so a small packaged Win32 helper resolves and activates the target window's HWND. Every top-level Cursor window is owned by one shared Electron main process, so the native window title is the only reliable discriminator. The target instance therefore learns its own HWND two ways:

- Fast path: when the window is focused, it captures the current foreground HWND (owned by `Cursor.exe`).
- General path: it runs `cursor --status`, finds its own extension-host PID in the process tree to read its `window [N]` native title, then enumerates top-level windows (`EnumWindows`) for the single `Cursor.exe` window with that exact title.

Both paths run at activation, so a window that has never been focused is still resolvable. The `cursor --status` resolution is also retried lazily if a focus request arrives before warm-up finishes.

For a focus request, the target passes its resolved HWND to the helper. The helper restores a minimized window, temporarily joins the relevant input queues, and requests foreground activation with the normal Win32 window APIs. The source verifies success through the target's `vscode.window.state.focused` state.

Requests expire after five seconds, carry an unpredictable per-instance token, and receive a bounded response over the same pipe.

If the target was started by an older extension version, disappeared, its title matches several windows, or Windows denies activation, the source offers Cursor's standard window picker and the existing new-window command.

### Current Composer detection

The extension tries, in order:

1. A session explicitly handed to a newly opened window by this extension.
2. Cursor's internal `composer.getOrderedSelectedComposerIds` command.
3. Cursor hook observations containing `conversation_id` and `workspace_roots`.
4. Cursor SQLite selected-composer values, shown only as `selected (unconfirmed)`.

The extension generates a local Cursor plugin under its global storage and registers it with the available plugin-path API. It observes:

- `sessionStart`
- `beforeSubmitPrompt`
- `sessionEnd`

Each window registers its own generated plugin and PowerShell hook, writing small JSON observations into a per-instance inbox. This binds the observation to that extension window. The hook always fails open and cannot block or modify prompts.

A hook is event-driven: switching tabs without an agent event may leave its value stale. The internal selected-composer command usually closes that gap, but it is also an unsupported compatibility API.

### Untracked window fallback

The elected leader periodically runs:

```powershell
cursor --status
```

Only the diagnostic `window [N]` rows are parsed. This can tell the extension that more Cursor windows exist than are publishing heartbeats, but it cannot safely assign those windows to a workspace or session.

If the command fails, a Windows CIM process-presence check is used. This proves only that Cursor is running.

When an untracked window could contain a session, the dot is gray rather than incorrectly orange.

## Switching and opening workspaces

When another tracked Cursor window already has a workspace open, use `Switch to Open Cursor Window`. The command is also available when the current window has that workspace open and at least one additional tracked window does.

`Open Workspace in New Cursor Window` remains available and invokes the supported built-in command:

```ts
await vscode.commands.executeCommand(
  'vscode.openFolder',
  vscode.Uri.file(folder),
  { forceNewWindow: true }
);
```

For a multi-root session, the extension writes a generated `.code-workspace` file under its global storage and opens that file in a new window.

## Resuming sessions

Agent CLI IDs and local IDE Composer IDs belong to different stores. The extension does not call `agent --resume=<IDE id>`.

There is currently no public Cursor command or deep link that opens a local IDE Composer by ID. Automatic resume therefore uses an explicitly isolated compatibility layer around:

```ts
await vscode.commands.executeCommand(
  'composer.openComposer',
  nativeComposerId,
  { view: 'pane' }
);
```

The complete handoff is:

1. The source window acquires a per-workspace launch lock and writes a 90-second intent containing the target workspace and Composer ID.
2. It opens the workspace with `forceNewWindow`.
3. The extension activates in the new window.
4. The new window atomically claims the matching intent.
5. It checks that `composer.openComposer` exists.
6. It invokes the command and writes a result for the source window.
7. The source window reports success or explains that only the workspace could be opened.

Claims use exclusive file creation, so two new windows cannot consume the same intent.

If Cursor removes or changes the internal command, the important fallback still succeeds: the requested workspace remains open in its new Cursor window. Set `cursorSessions.experimentalIdeResume` to `false` to disable the internal command deliberately.

## Settings

Open Cursor Settings and search for `Cursor Session Explorer`.

Available settings:

- `cursorSessions.watchEnabled`
  - Default: `true`
  - Enables leader-only filesystem watches.
- `cursorSessions.recoveryScanSeconds`
  - Default: `60`
  - Full safety-scan interval.
- `cursorSessions.discoveryTimeoutSeconds`
  - Default: `120` (5–1800 seconds).
  - Time budget per catalog scan. Increase this if discovery times out on a large profile.
- `cursorSessions.experimentalIdeResume`
  - Default: `true`
  - Enables `composer.openComposer`.
- `cursorSessions.diagnosticProbeSeconds`
  - Default: `30`
  - Interval for conservative untracked-window detection.
- `cursorSessions.maxSqliteRows`
  - Default: `100000`
  - Per-capability SQLite row limit.
- `cursorSessions.maxValueBytes`
  - Default: `8388608`
  - Maximum JSON value size accepted from Cursor stores.

The experimental resume toggle is read when each command runs. Changes to watcher, recovery, diagnostic-probe, and discovery-limit settings require an extension-host reload; changing them also requests a catalog refresh so existing cached data is not left stale.

## Development installation

Prerequisites:

- Windows 10 or newer.
- Cursor 3.19.7 or a compatible build based on VS Code 1.128 or newer.
- Node.js 24 and npm when building from source.
- The Windows .NET Framework C# compiler when building the native helper from source.

From the repository root:

```powershell
cd C:\dev\research\AI\SessionExtension
npm install
npm run check
```

Open the folder in Cursor and press `F5`. The included `.vscode/launch.json` compiles the project and opens an Extension Development Host.

In the development host, select the `Cursor Sessions` icon in the Activity Bar.

## VSIX installation

Build a package:

```powershell
cd C:\dev\research\AI\SessionExtension
npm install
npm run package
```

This creates a file similar to:

```text
cursor-session-explorer-0.1.15.vsix
```

Install it:

1. Open Cursor.
2. Open the Extensions view.
3. Select the `...` menu.
4. Choose `Install from VSIX...`.
5. Select the generated file.
6. Reload every currently open Cursor window.

Reloading existing windows is important: only windows in which the extension is active can publish exact workspace/session presence.

## Using the extension

1. Select `Cursor Sessions` in the Activity Bar.
2. Use the upper `Live Workspaces` pane for workspaces open in tracked Cursor windows. The current blue workspace opens by default.
3. Use the lower `Other Workspaces` pane for the remaining catalog and unassigned plans.
4. On a purple workspace, choose `Switch to Open Cursor Window`.
5. If several tracked windows have that workspace open, select one from the picker.
6. Choose `Open Workspace in New Cursor Window` when a separate window is wanted.
7. Right-click a session and choose `Resume Session in New Cursor Window`.
8. Right-click a plan and choose `Open Plan`.
9. Use either pane's refresh icon if an expected change has not appeared yet.

## Validation

Run:

```powershell
npm run check
```

The tests cover:

- workspace path/URI normalization;
- Cursor plan front matter and structured keys;
- unique and ambiguous plan binding;
- desktop/transcript identity merging;
- incremental transcript parsing;
- read-only SQLite capability probing;
- current/other/unknown lifecycle projection;
- live/other workspace partitioning and current-workspace ancestry;
- authenticated exact-instance window-focus routing;
- extension-host-to-window-title resolution from `cursor --status`;
- `cursor --status` parsing.

The packaging command runs compilation and tests before producing a VSIX.

## Privacy and safety

- Cursor databases and transcripts are opened read-only.
- The extension does not upload catalog data.
- Shared snapshots and heartbeats stay under the extension's local global-storage directory.
- Window-focus requests stay on local per-instance named pipes and expire after five seconds.
- The packaged native-focus helper runs locally and accepts only capture/focus operations with validated numeric window handles.
- The generated hook records only event name, Composer ID, workspace roots, and timestamp.
- The hook always returns `{}` and is configured to fail open.
- Plan files are not changed by discovery. Opening one in the editor gives the user the editor's normal ability to edit it.
- No workspace scripts or executables are run.

## Known limitations

- Cursor's SQLite schema, selected-composer commands, plugin registration API, `composer.openComposer`, and `workbench.action.focusWindow` are not stable public contracts.
- Windows can still deny a foreground request. The standard Cursor window picker remains the final fallback.
- Exact cross-window status requires this extension to be active in each Cursor window.
- `cursor --status` output is diagnostic text and may change.
- Hook observations occur only on agent events; a tab switch alone does not fire a hook.
- A large first scan can take several seconds. It runs in one elected window, and SQLite work runs off the extension-host thread.
- The first release targets local Windows Cursor. Remote, WSL, macOS, and Linux workspaces are not implemented.
- A plan is deliberately left unassigned when ownership evidence is ambiguous.

## Troubleshooting

### The view is empty

- Click Refresh.
- Open `View | Output`.
- Select `Cursor Session Explorer`.
- Confirm these paths exist for your profile:

```text
%USERPROFILE%\.cursor\projects
%APPDATA%\Cursor\User\globalStorage\state.vscdb
```

### A session is gray

Gray means the extension lacks enough evidence to call it live or closed. Reload other Cursor windows so they activate the extension, then submit or focus the relevant Composer.

### A session opens only the workspace

Check `cursorSessions.experimentalIdeResume`. If it is enabled, inspect the output channel for `composer.openComposer` compatibility errors. Cursor may have changed or removed the internal command.

### A tracked workspace does not switch windows

Reload the target Cursor window so the current extension version can publish its focus endpoint and resolve its HWND. The Output channel records whether the HWND was captured from focus or resolved from `cursor --status`. If focusing still fails, use the offered standard Cursor window picker and inspect that channel for named-pipe, `cursor --status`, native-helper, or foreground-activation errors. A window whose native title is shared by another window is resolved through the picker instead.

### Hook detection does not update

- Check Cursor's Hooks output/settings.
- Reload the window after first installation.
- Start a new Composer or submit a prompt to trigger an observation.
- The internal current-composer command may still provide detection even if hooks are unavailable.

### Catalog updates continuously

The catalog watcher filters only Cursor data files and should ignore the extension's own snapshot and heartbeat files. Check the output channel for the changed filename and report any unexpected path.

### SQLite warnings

Cursor can rotate or lock a database briefly while writing. The extension retains the previous valid source result. A later watcher event or recovery scan normally resolves the warning.
