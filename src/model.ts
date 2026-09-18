export type Evidence =
  | 'observed'
  | 'corroborated'
  | 'heuristic'
  | 'unavailable';

export type WorkspaceKind = 'normal' | 'unknown' | 'none';

export interface WorkspaceInfo {
  key: string;
  label: string;
  roots: string[];
  kind: WorkspaceKind;
}

export type PlanActivityKind = 'created' | 'updated' | 'referenced';

export interface PlanActivity {
  id: string;
  kind: PlanActivityKind;
  nativeSessionId: string;
  sourcePath: string;
  timestamp?: number;
  planPath?: string;
  structuredKey?: string;
  markdown?: string;
  successful: boolean;
}

export type SessionKind = 'main' | 'subagent';

export interface SessionInfo {
  catalogId: string;
  nativeId: string;
  title: string;
  sessionKind: SessionKind;
  parentSessionId?: string;
  subagentType?: string;
  workspace: WorkspaceInfo;
  startedAt?: number;
  lastActivity?: number;
  transcriptPaths: string[];
  selectedInStore: boolean;
  hasContent: boolean;
  model?: string;
  mode?: string;
  planActivities: PlanActivity[];
  metadata: Record<string, string | undefined>;
}

export type PlanBindingReason =
  | 'structured-content'
  | 'explicit-path'
  | 'ambiguous'
  | 'unbound';

export interface PlanInfo {
  catalogId: string;
  title: string;
  path: string;
  markdown: string;
  structuredKey?: string;
  modifiedAt?: number;
  workspace: WorkspaceInfo;
  boundSessionId?: string;
  bindingEvidence: Evidence;
  bindingReason: PlanBindingReason;
}

export const catalogSchemaVersion = 2 as const;

export interface CatalogSnapshot {
  schemaVersion: typeof catalogSchemaVersion;
  revision: string;
  generatedAt: number;
  writerInstanceId: string;
  writerExtensionVersion: string;
  sessions: SessionInfo[];
  plans: PlanInfo[];
  warnings: string[];
}

export type ComposerEvidence =
  | 'launch-intent'
  | 'internal-command'
  | 'hook';

export interface WindowPresence {
  schemaVersion: 1;
  instanceId: string;
  extensionHostPid: number;
  startedAt: number;
  extensionVersion?: string;
  catalogSchemaVersion?: number;
  workspace?: WorkspaceInfo;
  focused: boolean;
  lastFocusedAt?: number;
  focusPipeName?: string;
  focusToken?: string;
  currentComposerId?: string;
  composerEvidence?: ComposerEvidence;
  composerObservedAt?: number;
  composerDetectionAvailable: boolean;
  cursorVersion: string;
  updatedAt: number;
}

export interface WindowFocusOutcome {
  kind: 'focused' | 'unsupported' | 'failed';
  message?: string;
}

export interface MachineStatus {
  schemaVersion: 1;
  observedAt: number;
  cursorRunning: boolean;
  reportedWindowCount?: number;
  probe: 'cursor-status' | 'process' | 'unavailable';
  cursorVersion?: string;
  warning?: string;
}

export interface HookObservation {
  schemaVersion: 1;
  eventId: string;
  eventName: string;
  conversationId?: string;
  workspaceRoots: string[];
  isBackgroundAgent?: boolean;
  observedAt: number;
}

export interface LaunchIntent {
  schemaVersion: 1;
  requestId: string;
  requesterInstanceId: string;
  workspace: WorkspaceInfo;
  nativeSessionId: string;
  sessionTitle: string;
  createdAt: number;
  expiresAt: number;
}

export interface LaunchResult {
  schemaVersion: 1;
  requestId: string;
  targetInstanceId: string;
  completedAt: number;
  kind: 'resumed' | 'unsupported' | 'failed';
  message?: string;
}

export interface DiscoveryLimits {
  maxSqliteRows: number;
  maxValueBytes: number;
  maxTranscriptBytes: number;
}

export interface SourceResult<T> {
  items: T[];
  warnings: string[];
  complete: boolean;
}

export const unknownWorkspace: WorkspaceInfo = {
  key: 'unknown-workspace',
  label: 'Unknown workspace',
  roots: [],
  kind: 'unknown'
};

export const noWorkspace: WorkspaceInfo = {
  key: 'no-workspace',
  label: 'No workspace',
  roots: [],
  kind: 'none'
};
