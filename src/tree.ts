import path from 'node:path';
import * as vscode from 'vscode';
import type {
  CatalogSnapshot,
  MachineStatus,
  PlanInfo,
  SessionInfo,
  WindowPresence,
  WorkspaceInfo
} from './model';
import {
  resolveSessionStatus,
  resolveWorkspaceLocation,
  type SessionStatus,
  type WorkspaceLocation
} from './presence';
import { comparePlansByRecency, planLastModifiedAt } from './plans';

export type SessionTreeNodeKind =
  | 'folder'
  | 'workspace'
  | 'session'
  | 'plan'
  | 'unassigned-plans';

export class SessionTreeNode {
  public constructor(
    public readonly kind: SessionTreeNodeKind,
    public readonly id: string,
    public readonly label: string,
    public readonly workspace?: WorkspaceInfo,
    public readonly session?: SessionInfo,
    public readonly plan?: PlanInfo,
    public readonly sessions: readonly SessionInfo[] = [],
    public readonly plans: readonly PlanInfo[] = [],
    public readonly children: readonly SessionTreeNode[] = [],
    public readonly folderPath?: string
  ) {}
}

export interface WorkspaceGroup {
  workspace: WorkspaceInfo;
  sessions: SessionInfo[];
  plans: PlanInfo[];
  latestActivity: number;
}

export type WorkspaceTreeScope = 'all' | 'live' | 'other';

export class SessionTreeProvider
  implements vscode.TreeDataProvider<SessionTreeNode>
{
  private readonly changedEmitter =
    new vscode.EventEmitter<SessionTreeNode | undefined | null | void>();
  private snapshot: CatalogSnapshot | undefined;
  private instances: readonly WindowPresence[] = [];
  private machineStatus: MachineStatus | undefined;
  private roots: SessionTreeNode[] = [];

  public readonly onDidChangeTreeData = this.changedEmitter.event;

  public constructor(
    public readonly currentInstanceId: string,
    private readonly scope: WorkspaceTreeScope = 'all'
  ) {}

  public updateCatalog(
    snapshot: CatalogSnapshot | undefined,
    machineStatus: MachineStatus | undefined
  ): void {
    this.snapshot = snapshot;
    this.machineStatus = machineStatus;
    this.rebuildRoots();
    this.changedEmitter.fire();
  }

  public updateInstances(instances: readonly WindowPresence[]): void {
    this.instances = instances;
    this.rebuildRoots();
    this.changedEmitter.fire();
  }

  public refresh(): void {
    this.changedEmitter.fire();
  }

  public getTreeItem(element: SessionTreeNode): vscode.TreeItem {
    switch (element.kind) {
      case 'folder':
        return this.folderTreeItem(element);
      case 'workspace':
        return this.workspaceTreeItem(element);
      case 'session':
        return this.sessionTreeItem(element);
      case 'plan':
        return this.planTreeItem(element);
      case 'unassigned-plans':
        return this.unassignedTreeItem(element);
    }
  }

  public getChildren(
    element?: SessionTreeNode
  ): vscode.ProviderResult<SessionTreeNode[]> {
    if (element === undefined) {
      return this.roots;
    }
    return [...element.children];
  }

  public getParent(
    element: SessionTreeNode
  ): vscode.ProviderResult<SessionTreeNode> {
    return findParent(this.roots, element.id);
  }

  public dispose(): void {
    this.changedEmitter.dispose();
  }

  private folderTreeItem(element: SessionTreeNode): vscode.TreeItem {
    const item = new vscode.TreeItem(
      element.label,
      isFilesystemRoot(element.folderPath) ||
        nodeContainsCurrentWorkspace(
          element,
          this.instances,
          this.currentInstanceId
        )
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed
    );
    item.id = element.id;
    item.contextValue = 'cursorFolder';
    item.iconPath = new vscode.ThemeIcon('folder');
    const liveCount = element.sessions.filter(
      session =>
        resolveSessionStatus(
          session,
          this.instances,
          this.currentInstanceId,
          this.machineStatus
        ).lifecycle === 'live'
    ).length;
    const subagentCount = element.sessions.filter(
      session => session.sessionKind === 'subagent'
    ).length;
    item.description = folderDescription(
      element.sessions.length - subagentCount,
      subagentCount,
      element.plans.length,
      liveCount
    );
    item.tooltip = folderTooltip(
      element.folderPath ?? element.label,
      element.sessions.length - subagentCount,
      subagentCount,
      element.plans.length,
      liveCount
    );
    return item;
  }

  private workspaceTreeItem(element: SessionTreeNode): vscode.TreeItem {
    const workspace = element.workspace!;
    const location = resolveWorkspaceLocation(
      workspace,
      this.instances,
      this.currentInstanceId
    );
    const item = new vscode.TreeItem(
      element.label,
      location.kind === 'current'
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed
    );
    item.id = element.id;
    item.contextValue =
      location.otherWindowCount > 0
        ? 'cursorWorkspaceWithOpenWindow'
        : 'cursorWorkspace';
    item.iconPath = workspaceIcon(location);
    const subagentCount = element.sessions.filter(
      session => session.sessionKind === 'subagent'
    ).length;
    item.description = workspaceDescription(
      element.sessions.length - subagentCount,
      subagentCount,
      element.plans.length,
      location
    );
    item.tooltip = workspaceTooltip(workspace, location);
    return item;
  }

  private sessionTreeItem(element: SessionTreeNode): vscode.TreeItem {
    const session = element.session!;
    const status = resolveSessionStatus(
      session,
      this.instances,
      this.currentInstanceId,
      this.machineStatus
    );
    const item = new vscode.TreeItem(
      element.label,
      element.children.length === 0
        ? vscode.TreeItemCollapsibleState.None
        : vscode.TreeItemCollapsibleState.Collapsed
    );
    item.id = element.id;
    item.contextValue =
      session.sessionKind === 'subagent'
        ? 'cursorSubagentSession'
        : 'cursorSession';
    item.command = {
      command: 'cursorSessions.showSessionDetails',
      title: 'Show Session Details',
      arguments: [element]
    };
    const visual = sessionVisual(session, status);
    item.iconPath = new vscode.ThemeIcon(
      visual.iconId,
      new vscode.ThemeColor(visual.colorId)
    );
    const parent =
      session.parentSessionId === undefined
        ? undefined
        : this.snapshot?.sessions.find(
            candidate => candidate.catalogId === session.parentSessionId
          );
    item.description = sessionDescription(
      session,
      status,
      element.children.length
    );
    item.tooltip = sessionTooltip(
      session,
      status,
      parent,
      element.children.length
    );
    return item;
  }

  private planTreeItem(element: SessionTreeNode): vscode.TreeItem {
    const plan = element.plan!;
    const owner = this.snapshot?.sessions.find(
      session => session.catalogId === plan.boundSessionId
    );
    const item = new vscode.TreeItem(
      element.label,
      vscode.TreeItemCollapsibleState.None
    );
    item.id = element.id;
    item.contextValue = 'cursorPlan';
    item.iconPath = new vscode.ThemeIcon(
      'checklist',
      new vscode.ThemeColor('cursorSessions.plan')
    );
    const binding =
      owner === undefined
        ? `Plan · ${
            plan.bindingReason === 'ambiguous'
              ? 'Ambiguous owner'
              : 'Unbound'
          }`
        : `Plan · ${owner.title}`;
    item.description = plan.workspaceInference ? `${binding} · inferred workspace` : binding;
    item.tooltip = planTooltip(plan, owner);
    return item;
  }

  private unassignedTreeItem(element: SessionTreeNode): vscode.TreeItem {
    const item = new vscode.TreeItem(
      element.label,
      vscode.TreeItemCollapsibleState.Collapsed
    );
    item.id = element.id;
    item.contextValue = 'cursorUnassignedPlans';
    item.iconPath = new vscode.ThemeIcon(
      'archive',
      new vscode.ThemeColor('cursorSessions.plan')
    );
    item.description = `${element.plans.length} plan${
      element.plans.length === 1 ? '' : 's'
    }`;
    item.tooltip =
      'Plans that could not be assigned to exactly one Cursor session and workspace.';
    return item;
  }

  private rebuildRoots(): void {
    this.roots =
      this.snapshot === undefined
        ? []
        : buildScopedTreeRoots(
            this.snapshot,
            this.instances,
            this.scope
          );
  }
}

interface WorkspacePlacement {
  rootPath?: string;
  node: SessionTreeNode;
  latestActivity: number;
  sessions: SessionInfo[];
  plans: PlanInfo[];
}

interface FolderTrieNode {
  segment: string;
  fullPath: string;
  children: Map<string, FolderTrieNode>;
  workspace?: WorkspacePlacement;
}

interface ProjectedNode {
  node: SessionTreeNode;
  latestActivity: number;
  sortKey: string;
  sessions: SessionInfo[];
  plans: PlanInfo[];
}

interface BuildTreeOptions {
  workspaceFilter?: (workspace: WorkspaceInfo) => boolean;
  includeUnassignedPlans?: boolean;
  additionalWorkspaces?: readonly WorkspaceInfo[];
}

export function buildScopedTreeRoots(
  snapshot: CatalogSnapshot,
  instances: readonly WindowPresence[],
  scope: WorkspaceTreeScope
): SessionTreeNode[] {
  if (scope === 'all') {
    return buildTreeRoots(snapshot);
  }
  const liveWorkspaceKeys = new Set(
    instances
      .map(instance => instance.workspace?.key)
      .filter((key): key is string => key !== undefined)
  );
  return buildTreeRoots(snapshot, {
    workspaceFilter: workspace =>
      scope === 'live'
        ? liveWorkspaceKeys.has(workspace.key)
        : !liveWorkspaceKeys.has(workspace.key),
    includeUnassignedPlans: scope === 'other',
    additionalWorkspaces:
      scope === 'live'
        ? instances
            .map(instance => instance.workspace)
            .filter(
              (workspace): workspace is WorkspaceInfo =>
                workspace !== undefined
            )
        : []
  });
}

export function buildTreeRoots(
  snapshot: CatalogSnapshot,
  options: BuildTreeOptions = {}
): SessionTreeNode[] {
  const projection = buildWorkspaceGroups(snapshot);
  const groups = [...projection.groups];
  const knownWorkspaceKeys = new Set(
    groups.map(group => group.workspace.key)
  );
  for (const workspace of options.additionalWorkspaces ?? []) {
    if (!knownWorkspaceKeys.has(workspace.key)) {
      knownWorkspaceKeys.add(workspace.key);
      groups.push({
        workspace,
        sessions: [],
        plans: [],
        latestActivity: 0
      });
    }
  }
  const placements = groups
    .filter(
      group =>
        options.workspaceFilter?.(group.workspace) ?? true
    )
    .map(group => {
      const rootPath = rootedWorkspacePath(group.workspace);
      return {
        rootPath,
        node: createWorkspaceNode(group, rootPath),
        latestActivity: group.latestActivity,
        sessions: group.sessions,
        plans: group.plans
      } satisfies WorkspacePlacement;
    });

  const trie: FolderTrieNode = {
    segment: '',
    fullPath: '',
    children: new Map()
  };
  const special: WorkspacePlacement[] = [];
  for (const placement of placements) {
    if (placement.rootPath === undefined) {
      special.push(placement);
    } else {
      insertWorkspace(trie, placement);
    }
  }

  const projected: ProjectedNode[] = [
    ...[...trie.children.values()].map(convertTrie),
    ...special.map(placement => ({
      node: placement.node,
      latestActivity: placement.latestActivity,
      sortKey: placement.node.label,
      sessions: placement.sessions,
      plans: placement.plans
    }))
  ];
  const roots = projected
    .sort(
      (left, right) =>
        Number(isUnknownWorkspaceNode(left.node)) -
          Number(isUnknownWorkspaceNode(right.node)) ||
        right.latestActivity - left.latestActivity ||
        left.sortKey.localeCompare(right.sortKey, undefined, {
          sensitivity: 'base'
        })
    )
    .map(item => item.node);

  if (
    options.includeUnassignedPlans !== false &&
    projection.unassignedPlans.length > 0
  ) {
    roots.push(
      new SessionTreeNode(
        'unassigned-plans',
        'unassigned-plans',
        'Unassigned Plans',
        undefined,
        undefined,
        undefined,
        [],
        projection.unassignedPlans,
        projection.unassignedPlans.map(createPlanNode)
      )
    );
  }
  return roots;
}

function createWorkspaceNode(
  group: WorkspaceGroup,
  rootPath: string | undefined
): SessionTreeNode {
  const label =
    rootPath === undefined
      ? group.workspace.label
      : leafName(rootPath) ?? group.workspace.label;
  const sessionNodes = createSessionNodes(group.sessions);
  const planNodes = group.plans.map(createPlanNode);
  return new SessionTreeNode(
    'workspace',
    `workspace:${group.workspace.key}`,
    label,
    group.workspace,
    undefined,
    undefined,
    group.sessions,
    group.plans,
    [...sessionNodes, ...planNodes]
  );
}

function createSessionNodes(
  sessions: readonly SessionInfo[]
): SessionTreeNode[] {
  // Allocate before attaching so descendants can arrive before their parents.
  const nodes = new Map<string, SessionTreeNode>();
  const children = new Map<string, SessionTreeNode[]>();
  for (const session of sessions) {
    const nested: SessionTreeNode[] = [];
    children.set(session.catalogId, nested);
    nodes.set(session.catalogId, new SessionTreeNode(
      'session',
      `session:${session.catalogId}`,
      session.title,
      session.workspace,
      session,
      undefined,
      [session],
      [],
      nested
    ));
  }
  const roots: SessionTreeNode[] = [];
  for (const session of sessions) {
    const siblings = session.sessionKind === 'subagent' && session.parentSessionId
      ? children.get(session.parentSessionId) : undefined;
    (siblings ?? roots).push(nodes.get(session.catalogId)!);
  }
  return roots;
}

function createPlanNode(plan: PlanInfo): SessionTreeNode {
  return new SessionTreeNode(
    'plan',
    `plan:${plan.catalogId}`,
    plan.title,
    plan.workspace,
    undefined,
    plan
  );
}

function convertTrie(node: FolderTrieNode): ProjectedNode {
  if (node.workspace !== undefined) {
    const placement = node.workspace;
    const self: ProjectedNode = {
      node: placement.node,
      latestActivity: placement.latestActivity,
      sortKey: placement.node.label,
      sessions: placement.sessions,
      plans: placement.plans
    };
    const nested = orderTrieChildren(node);
    if (nested.length === 0) {
      return self;
    }
    return buildFolderNode(
      node.fullPath,
      node.segment,
      [self, ...nested]
    );
  }

  const labelParts = [node.segment];
  let current = node;
  while (
    current.workspace === undefined &&
    current.children.size === 1
  ) {
    const only = [...current.children.values()][0]!;
    if (only.workspace !== undefined) {
      break;
    }
    labelParts.push(only.segment);
    current = only;
  }
  return buildFolderNode(
    current.fullPath,
    joinSegments(labelParts),
    orderTrieChildren(current)
  );
}

function orderTrieChildren(node: FolderTrieNode): ProjectedNode[] {
  return [...node.children.values()]
    .map(convertTrie)
    .sort(
      (left, right) =>
        right.latestActivity - left.latestActivity ||
        left.sortKey.localeCompare(right.sortKey, undefined, {
          sensitivity: 'base'
        })
    );
}

function buildFolderNode(
  fullPath: string,
  label: string,
  members: ProjectedNode[]
): ProjectedNode {
  const sessions = members.flatMap(item => item.sessions);
  const plans = members.flatMap(item => item.plans);
  const latestActivity = members.reduce(
    (latest, item) => Math.max(latest, item.latestActivity),
    0
  );
  const children = members.map(item => item.node);
  return {
    node: new SessionTreeNode(
      'folder',
      `folder:${fullPath.toLocaleUpperCase()}`,
      label,
      undefined,
      undefined,
      undefined,
      sessions,
      plans,
      children,
      fullPath
    ),
    latestActivity,
    sortKey: label,
    sessions,
    plans
  };
}

function insertWorkspace(
  root: FolderTrieNode,
  placement: WorkspacePlacement
): void {
  let current = root;
  for (const step of splitFilesystemPath(placement.rootPath!)) {
    const key = step.segment.toLocaleUpperCase();
    let child = current.children.get(key);
    if (child === undefined) {
      child = {
        segment: step.segment,
        fullPath: step.fullPath,
        children: new Map()
      };
      current.children.set(key, child);
    }
    current = child;
  }
  current.workspace ??= placement;
}

function rootedWorkspacePath(
  workspace: WorkspaceInfo
): string | undefined {
  if (workspace.kind !== 'normal' || workspace.roots.length !== 1) {
    return undefined;
  }
  const candidate = workspace.roots[0]!;
  return path.isAbsolute(candidate) ? candidate : undefined;
}

function splitFilesystemPath(
  value: string
): Array<{ segment: string; fullPath: string }> {
  const parsed = path.parse(value);
  const result: Array<{ segment: string; fullPath: string }> = [];
  let accumulated = parsed.root;
  if (parsed.root.length > 0) {
    result.push({
      segment: parsed.root,
      fullPath: parsed.root
    });
  }
  const remainder = value.slice(parsed.root.length);
  for (const segment of remainder.split(/[\\/]+/).filter(Boolean)) {
    accumulated = joinSegments([accumulated, segment]);
    result.push({ segment, fullPath: accumulated });
  }
  return result;
}

function leafName(value: string): string | undefined {
  return splitFilesystemPath(value).at(-1)?.segment;
}

function joinSegments(parts: readonly string[]): string {
  let result = '';
  for (const part of parts) {
    if (part.length === 0) {
      continue;
    }
    if (result.length === 0) {
      result = part;
    } else if (result.endsWith('\\') || result.endsWith('/')) {
      result += part;
    } else {
      result += `${path.sep}${part}`;
    }
  }
  return result;
}

function isUnknownWorkspaceNode(node: SessionTreeNode): boolean {
  return (
    node.workspace?.kind === 'unknown' ||
    node.workspace?.kind === 'none'
  );
}

export function nodeContainsCurrentWorkspace(
  node: SessionTreeNode,
  instances: readonly WindowPresence[],
  currentInstanceId: string
): boolean {
  if (
    node.kind === 'workspace' &&
    node.workspace !== undefined &&
    resolveWorkspaceLocation(
      node.workspace,
      instances,
      currentInstanceId
    ).kind === 'current'
  ) {
    return true;
  }
  return node.children.some(child =>
    nodeContainsCurrentWorkspace(
      child,
      instances,
      currentInstanceId
    )
  );
}

function findParent(
  roots: readonly SessionTreeNode[],
  childId: string
): SessionTreeNode | undefined {
  for (const root of roots) {
    if (root.children.some(child => child.id === childId)) {
      return root;
    }
    const nested = findParent(root.children, childId);
    if (nested !== undefined) {
      return nested;
    }
  }
  return undefined;
}

export function buildWorkspaceGroups(snapshot: CatalogSnapshot): {
  groups: WorkspaceGroup[];
  unassignedPlans: PlanInfo[];
} {
  const groups = new Map<string, WorkspaceGroup>();
  for (const session of snapshot.sessions) {
    const workspace = session.workspaceInference?.workspace ?? session.workspace;
    let group = groups.get(workspace.key);
    if (group === undefined) {
      group = {
        workspace,
        sessions: [],
        plans: [],
        latestActivity: 0
      };
      groups.set(workspace.key, group);
    }
    group.sessions.push(session);
    group.latestActivity = Math.max(
      group.latestActivity,
      session.lastActivity ?? 0
    );
  }

  const unassignedPlans: PlanInfo[] = [];
  for (const plan of snapshot.plans) {
    const workspace = plan.workspaceInference?.workspace ?? plan.workspace;
    if (workspace.kind !== 'normal') {
      unassignedPlans.push(plan);
      continue;
    }
    let group = groups.get(workspace.key);
    if (group === undefined) {
      group = {
        workspace,
        sessions: [],
        plans: [],
        latestActivity: 0
      };
      groups.set(workspace.key, group);
    }
    group.plans.push(plan);
    group.latestActivity = Math.max(
      group.latestActivity,
      planLastModifiedAt(plan, snapshot.sessions)
    );
  }

  for (const group of groups.values()) {
    group.sessions.sort(
      (left, right) =>
        (right.lastActivity ?? 0) - (left.lastActivity ?? 0) ||
        left.title.localeCompare(right.title, undefined, {
          sensitivity: 'base'
        }) ||
        left.nativeId.localeCompare(right.nativeId)
    );
    group.plans.sort((left, right) =>
      comparePlansByRecency(left, right, snapshot.sessions)
    );
  }
  unassignedPlans.sort((left, right) =>
    comparePlansByRecency(left, right, snapshot.sessions)
  );

  return {
    groups: [...groups.values()].sort(
      (left, right) =>
        right.latestActivity - left.latestActivity ||
        left.workspace.label.localeCompare(
          right.workspace.label,
          undefined,
          { sensitivity: 'base' }
        )
    ),
    unassignedPlans
  };
}

function isFilesystemRoot(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const root = path.parse(value).root;
  return (
    root.length > 0 &&
    root.localeCompare(value, undefined, {
      sensitivity: 'base'
    }) === 0
  );
}

function folderDescription(
  sessionCount: number,
  subagentCount: number,
  planCount: number,
  liveCount: number
): string {
  const parts = [
    `${sessionCount} session${sessionCount === 1 ? '' : 's'}`
  ];
  if (planCount > 0) {
    parts.push(`${planCount} plan${planCount === 1 ? '' : 's'}`);
  }
  if (subagentCount > 0) {
    parts.push(
      `${subagentCount} subagent${subagentCount === 1 ? '' : 's'}`
    );
  }
  if (liveCount > 0) {
    parts.push(`${liveCount} live`);
  }
  return parts.join(' · ');
}

function folderTooltip(
  folderPath: string,
  sessionCount: number,
  subagentCount: number,
  planCount: number,
  liveCount: number
): vscode.MarkdownString {
  const tooltip = new vscode.MarkdownString();
  tooltip.appendMarkdown('**Folder**\n\n');
  tooltip.appendText(folderPath);
  tooltip.appendMarkdown('\n\n');
  tooltip.appendText(
    folderDescription(
      sessionCount,
      subagentCount,
      planCount,
      liveCount
    )
  );
  return tooltip;
}

function workspaceIcon(location: WorkspaceLocation): vscode.ThemeIcon {
  if (location.kind === 'current') {
    return new vscode.ThemeIcon(
      'root-folder',
      new vscode.ThemeColor('cursorSessions.workspace.current')
    );
  }
  if (location.kind === 'other') {
    return new vscode.ThemeIcon(
      'root-folder',
      new vscode.ThemeColor('cursorSessions.workspace.other')
    );
  }
  return new vscode.ThemeIcon('root-folder');
}

function workspaceDescription(
  sessionCount: number,
  subagentCount: number,
  planCount: number,
  location: WorkspaceLocation
): string {
  const countParts = [
    `${sessionCount} session${sessionCount === 1 ? '' : 's'}`
  ];
  if (subagentCount > 0) {
    countParts.push(
      `${subagentCount} subagent${subagentCount === 1 ? '' : 's'}`
    );
  }
  countParts.push(`${planCount} plan${planCount === 1 ? '' : 's'}`);
  const counts = countParts.join(' · ');
  if (location.kind === 'current') {
    return `${counts} · current${
      location.otherWindowCount > 0
        ? ` + ${location.otherWindowCount} other`
        : ''
    }`;
  }
  if (location.kind === 'other') {
    return `${counts} · ${location.otherWindowCount} other window${
      location.otherWindowCount === 1 ? '' : 's'
    }`;
  }
  return counts;
}

export function sessionDescription(
  session: SessionInfo,
  status: SessionStatus,
  subagentCount: number
): string {
  const parts: string[] = [];
  if (session.subagentType?.toLowerCase() === 'side-chat') {
    parts.push('Side chat');
  }
  if (session.sessionKind === 'subagent') {
    parts.push(session.subagentType ?? 'subagent');
  } else if (session.mode !== undefined) {
    parts.push(displaySessionValue(session.mode));
  }
  if (session.model !== undefined) {
    parts.push(displaySessionValue(session.model));
  }
  if (session.lastActivity !== undefined) {
    parts.push(relativeTime(session.lastActivity));
  }
  if (session.workspaceInference) {
    parts.push('inferred workspace');
  }
  if (subagentCount > 0) {
    parts.push(
      `${subagentCount} subagent${subagentCount === 1 ? '' : 's'}`
    );
  }
  if (status.location === 'current') {
    parts.push('current session');
  } else if (status.location === 'other') {
    parts.push('another window');
  } else if (status.location === 'selected') {
    parts.push('selected (unconfirmed)');
  }
  return parts.join(' · ');
}

export function sessionVisual(
  session: SessionInfo,
  status: SessionStatus
): { iconId: string; colorId: string } {
  const selectedHint = status.location === 'selected';
  return {
    iconId:
      session.sessionKind === 'subagent'
        ? 'robot'
        : selectedHint
          ? 'circle-outline'
          : 'circle-filled',
    colorId: selectedHint
      ? 'cursorSessions.session.selectedHint'
      : `cursorSessions.session.${status.lifecycle}`
  };
}

function workspaceTooltip(
  workspace: WorkspaceInfo,
  location: WorkspaceLocation
): vscode.MarkdownString {
  const tooltip = new vscode.MarkdownString();
  tooltip.appendMarkdown('**Workspace**\n\n');
  tooltip.appendText(workspace.label);
  for (const root of workspace.roots) {
    tooltip.appendMarkdown('\n\n');
    tooltip.appendText(root);
  }
  tooltip.appendMarkdown('\n\n');
  tooltip.appendText(
    location.kind === 'current'
      ? 'Open in this Cursor window.'
      : location.kind === 'other'
        ? `Open in ${location.otherWindowCount} other tracked Cursor window${
            location.otherWindowCount === 1 ? '' : 's'
          }.`
        : 'No tracked Cursor window currently has this workspace open.'
  );
  return tooltip;
}

function sessionTooltip(
  session: SessionInfo,
  status: SessionStatus,
  parent: SessionInfo | undefined,
  subagentCount: number
): vscode.MarkdownString {
  const tooltip = new vscode.MarkdownString();
  tooltip.appendMarkdown(
    session.sessionKind === 'subagent'
      ? '**Cursor subagent session**\n\n'
      : '**Cursor session**\n\n'
  );
  tooltip.appendText(session.title);
  tooltip.appendMarkdown('\n\nID: ');
  tooltip.appendText(session.nativeId);
  tooltip.appendMarkdown('\n\nType: ');
  tooltip.appendText(
    session.sessionKind === 'subagent'
      ? session.subagentType === undefined
        ? 'Subagent'
        : `Subagent (${session.subagentType})`
      : session.subagentType?.toLowerCase() === 'side-chat' ? 'Side chat' : 'Main session'
  );
  if (session.workspaceInference) {
    tooltip.appendMarkdown('\n\nInferred workspace (display only): ');
    tooltip.appendText(session.workspaceInference.evidence.join(', '));
  }
  if (parent !== undefined) {
    tooltip.appendMarkdown('\n\nParent: ');
    tooltip.appendText(`${parent.title} (${parent.nativeId})`);
  }
  if (session.model !== undefined) {
    tooltip.appendMarkdown('\n\nModel: ');
    tooltip.appendText(session.model);
  }
  if (session.mode !== undefined) {
    tooltip.appendMarkdown('\n\nMode: ');
    tooltip.appendText(session.mode);
  }
  tooltip.appendMarkdown('\n\nLifecycle: ');
  tooltip.appendText(status.lifecycle);
  tooltip.appendMarkdown('\n\nEvidence: ');
  tooltip.appendText(status.evidence);
  if (session.lastActivity !== undefined) {
    tooltip.appendMarkdown('\n\nLast activity: ');
    tooltip.appendText(new Date(session.lastActivity).toLocaleString());
  }
  if (subagentCount > 0) {
    tooltip.appendMarkdown('\n\nChild subagents: ');
    tooltip.appendText(subagentCount.toString());
  }
  tooltip.appendMarkdown('\n\n**Click to open persistent details.**');
  return tooltip;
}

function displaySessionValue(value: string): string {
  return value
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => {
      const lower = part.toLocaleLowerCase();
      if (lower === 'gpt') {
        return 'GPT';
      }
      return part.length === 0
        ? part
        : `${part[0]!.toLocaleUpperCase()}${part.slice(1)}`;
    })
    .join(' ');
}

function planTooltip(
  plan: PlanInfo,
  owner: SessionInfo | undefined
): vscode.MarkdownString {
  const tooltip = new vscode.MarkdownString();
  tooltip.appendMarkdown('**Cursor plan**\n\n');
  tooltip.appendText(plan.title);
  tooltip.appendMarkdown('\n\n');
  tooltip.appendText(plan.path);
  tooltip.appendMarkdown('\n\nBinding: ');
  tooltip.appendText(
    `${plan.bindingReason} (${plan.bindingEvidence})`
  );
  if (owner !== undefined) {
    tooltip.appendMarkdown('\n\nOwning session: ');
    tooltip.appendText(`${owner.title} (${owner.nativeId})`);
  }
  if (plan.workspaceInference) {
    tooltip.appendMarkdown('\n\nInferred workspace (display only): ');
    tooltip.appendText(plan.workspaceInference.evidence.join('; '));
  }
  return tooltip;
}

function relativeTime(timestamp: number): string {
  const elapsed = Math.max(0, Date.now() - timestamp);
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) {
    return 'now';
  }
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  return `${days}d`;
}
