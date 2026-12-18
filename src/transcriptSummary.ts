import type { PlanActivity } from './model';
import { planActivitiesFromTool, planReferencesFromPrompt } from './plans';
import {
  asArray,
  asString,
  firstString,
  firstValue,
  isRecord,
  maximum,
  minimum,
  preview,
  timestampFrom
} from './util';
import { extractWorkspaceRoots, normalizeRoot } from './workspace';

export interface TranscriptSource {
  path: string;
  projectKey: string;
  nativeId: string;
  layout: 'flat' | 'nested-main' | 'child';
  parentId?: string;
}

type Row = Record<string, unknown>;

const modelKeys = ['model', 'modelName', 'model_name', 'modelId', 'model_id'];
const modeKeys = ['mode', 'unifiedMode', 'unified_mode', 'composerMode', 'composer_mode'];
const timeKeys = [
  'timestamp', 'createdAt', 'created_at', 'time', 'updatedAt', 'updated_at',
  'timestampMs', 'timestamp_ms', 'createdAtMs', 'created_at_ms', 'ts'
];
const callIdKeys = [
  'tool_use_id', 'toolUseId', 'toolCallId', 'tool_call_id', 'callId', 'call_id'
];
const decoder = new TextDecoder('utf-8', { fatal: true });
export const maxEvidencePaths = 64;

// A checkpoint contains only parsed evidence, not the original transcript rows.
export class TranscriptSummary {
  public title?: string;
  public startedAt?: number;
  public lastActivity?: number;
  public model?: string;
  public mode?: string;
  public hasContent = false;
  public planActivities: PlanActivity[] = [];
  public workspaceRoots = new Set<string>();
  public observedRoots = new Set<string>();
  public toolPaths = new Set<string>();
  public promptPaths = new Set<string>();
  public warnings = new Set<string>();

  private _turn = 0;
  private _turnOpen = false;
  private _activitySequence = 0;
  private _calls = new Map<string, { start: number; end: number }>();

  public constructor(public readonly source: TranscriptSource) {}

  public clone(): TranscriptSummary {
    const copy = Object.assign(new TranscriptSummary(this.source), this);
    copy.workspaceRoots = new Set(this.workspaceRoots);
    copy.observedRoots = new Set(this.observedRoots);
    copy.toolPaths = new Set(this.toolPaths);
    copy.promptPaths = new Set(this.promptPaths);
    copy.warnings = new Set(this.warnings);
    copy._calls = new Map(this._calls);
    // Results replace activities rather than mutating shared checkpoint objects.
    copy.planActivities = [...this.planActivities];
    return copy;
  }

  public applyLine(bytes: Buffer): void {
    let row: unknown;
    try {
      const line = decoder.decode(bytes).trim();
      if (!line) {
        return;
      }
      row = JSON.parse(line) as unknown;
    } catch {
      this.warnings.add(`Ignored malformed JSONL record in '${this.source.path}'.`);
      return;
    }
    if (!isRecord(row)) {
      this.warnings.add(`Ignored non-object JSONL record in '${this.source.path}'.`);
      return;
    }

    for (const root of extractWorkspaceRoots(row, true)) {
      const normalized = normalizeRoot(root);
      if (normalized) {
        this.workspaceRoots.add(normalized);
      }
    }
    for (const root of extractWorkspaceRoots(row)) {
      const normalized = normalizeRoot(root);
      if (normalized && !this.workspaceRoots.has(normalized)) {
        this.addPath(this.observedRoots, normalized);
      }
    }
    const message = isRecord(row['message']) ? row['message'] : row;
    const timestamp = this.observeMetadata(row, message);
    const role = (firstString(row, 'role') ?? firstString(message, 'role'))?.toLowerCase();
    const type = this.type(row);
    if (type === 'turnended') {
      this.ensureTurn();
      this._turnOpen = false;
      return;
    }

    const content = firstValue(message, 'content', 'blocks') ?? asString(row['message']);
    const blocks = Array.isArray(content) ? content : [content];
    const direct = message !== row &&
      (this.isTool(message) || firstString(message, ...callIdKeys)) ? message : row;
    const result = role === 'tool' || this.isResult(direct);
    if (role === 'user' && !result && !this.isTool(direct)) {
      this.applyPrompt(blocks, timestamp);
    } else if (role === 'assistant') {
      this.ensureTurn();
    }

    for (const block of blocks) {
      if (isRecord(block)) {
        const blockTime = this.observeMetadata(block) ?? timestamp;
        if (this.isTool(block)) {
          this.applyTool(block, blockTime, false, this.failed(row) || this.failed(message));
          continue;
        }
      }
      if (role === 'assistant' && this.text(block)) {
        this.hasContent = true;
      }
    }
    for (const call of asArray(firstValue(message, 'tool_calls', 'toolCalls'))) {
      if (isRecord(call)) {
        this.applyTool(call, this.observeMetadata(call) ?? timestamp, false, this.failed(row));
      }
    }
    if (result || this.isTool(direct) || (this.callId(direct) && this.failed(direct))) {
      this.applyTool(direct, timestamp, result, this.failed(row) || this.failed(message));
    }
  }

  private observeMetadata(row: Row, fallback?: Row): number | undefined {
    const other = fallback === row ? undefined : fallback;
    this.model = firstString(row, ...modelKeys) ??
      (other && firstString(other, ...modelKeys)) ?? this.model;
    this.mode = firstString(row, ...modeKeys) ??
      (other && firstString(other, ...modeKeys)) ?? this.mode;
    const timestamp = timestampFrom(row, ...timeKeys) ?? (other && timestampFrom(other, ...timeKeys));
    this.startedAt = minimum(this.startedAt, timestamp);
    this.lastActivity = maximum(this.lastActivity, timestamp);
    return timestamp;
  }

  private type(row: Row): string {
    return (firstString(row, 'type', 'kind') ?? '').toLowerCase().replace(/[-_]/g, '');
  }

  private text(block: unknown): string | undefined {
    let text = asString(block);
    if (isRecord(block) && ['', 'text', 'inputtext'].includes(this.type(block))) {
      text = firstString(block, 'text', 'content', 'value');
    }
    return text?.trim().toUpperCase() === '[REDACTED]' ? undefined : text;
  }

  private ensureTurn(): void {
    if (!this._turnOpen) {
      this._turn++;
      this._turnOpen = true;
    }
  }

  private applyPrompt(blocks: unknown[], timestamp?: number): void {
    const raw = blocks.map(block => this.text(block)).filter(Boolean).join('\n');
    if (!raw) {
      return;
    }
    const references = planReferencesFromPrompt(
      this.source.parentId ?? this.source.nativeId, this.source.path, raw, timestamp
    );
    const cleaned = raw.replace(
      /<(system_reminder|user_info|attached_files|open_and_recently_viewed_files|timestamp)>[\s\S]*?(?:<\/\1>|$)/gi,
      ''
    );
    const queries = [...cleaned.matchAll(/<user_query>([\s\S]*?)(?:<\/user_query>|$)/gi)];
    const prompt = (queries.length ? queries.map(query => query[1]).join('\n') : cleaned)
      .replace(/^\s*\[REDACTED\]\s*$/gim, '').trim();
    if (!prompt && !references.length) {
      return;
    }
    this._turn++;
    this._turnOpen = true;
    this.hasContent = true;
    if (prompt) {
      this.title ??= preview(prompt, 160);
    }
    this.addActivities(references);
    for (const match of prompt.matchAll(
      /(?:^|[\s("'`@])((?:[a-z]:[\\/]|\\\\|\/(?!\/))[^<>\r\n"'`|),;]+)/gi
    )) {
      this.addPath(this.promptPaths, match[1]?.trim().replace(/\.$/, ''));
    }
  }

  private isResult(row: Row): boolean {
    return ['toolresult', 'toolresponse', 'functioncalloutput'].includes(this.type(row)) ||
      (!isRecord(row['function']) && firstString(row, ...callIdKeys) !== undefined &&
        firstValue(row, 'input', 'toolInput', 'tool_input', 'arguments') === undefined);
  }

  private isTool(row: Row): boolean {
    return this.isResult(row) ||
      ['tooluse', 'toolcall', 'functioncall'].includes(this.type(row)) ||
      (firstString(row, 'toolName', 'tool_name', 'name') !== undefined &&
        firstValue(row, 'toolInput', 'tool_input', 'input', 'arguments') !== undefined);
  }

  private callId(row: Row): string | undefined {
    return firstString(row, ...callIdKeys, 'id');
  }

  private failed(row: Row): boolean {
    const status = firstString(row, 'status', 'state')?.trim() ?? '';
    return /^(failed|failure|error|aborted|rejected|cancelled|canceled|denied)$/i.test(status) ||
      ['isFailure', 'is_failure', 'isAborted', 'is_aborted', 'aborted', 'isError', 'is_error']
        .some(key => row[key] === true || row[key] === 1 || row[key] === 'true') ||
      row['success'] === false || row['successful'] === false ||
      (row['error'] != null && row['error'] !== false);
  }

  private applyTool(row: Row, timestamp: number | undefined, result: boolean, failed: boolean): void {
    const id = this.callId(row);
    const call = isRecord(row['function']) ? row['function'] : row;
    const name = firstString(call, 'toolName', 'tool_name', 'name');
    let input = firstValue(call, 'toolInput', 'tool_input', 'input', 'arguments');
    const outcome = firstValue(row, 'result', 'tool_result', 'toolResult');
    failed ||= this.failed(row) || (isRecord(outcome) && this.failed(outcome));
    if (result || this.isResult(row) || !name || input === undefined) {
      const range = id && this._calls.get(id);
      if (failed && range) {
        for (let index = range.start; index < range.end; index++) {
          this.planActivities[index] = { ...this.planActivities[index]!, successful: false };
        }
      }
      return;
    }
    if (typeof input === 'string' && input.trimStart().startsWith('{')) {
      try {
        input = JSON.parse(input) as unknown;
      } catch {
        // Some tools use free-form strings rather than serialized arguments.
      }
    }
    this.hasContent = true;
    this.ensureTurn();
    if (this.source.layout !== 'child') {
      this.collectTargets(input);
    }
    const start = this.planActivities.length;
    this.addActivities(planActivitiesFromTool(
      this.source.parentId ?? this.source.nativeId,
      this.source.path, name, input, timestamp, !failed
    ));
    if (id && this.planActivities.length > start) {
      this._calls.set(id, { start, end: this.planActivities.length });
    }
  }

  private addActivities(activities: PlanActivity[]): void {
    for (const activity of activities) {
      this.planActivities.push({
        ...activity,
        // Identical edits in timestamp-free rows can have different outcomes.
        id: `${activity.id}:${++this._activitySequence}`,
        sourceSessionId: this.source.nativeId,
        turnNumber: this._turn
      });
    }
  }

  private addPath(paths: Set<string>, value: unknown): void {
    if (paths.size >= maxEvidencePaths) {
      return;
    }
    const candidate = asString(value)?.trim();
    if (!candidate || candidate.length > 4096) {
      return;
    }
    const normalized = normalizeRoot(candidate);
    if (normalized) {
      paths.add(normalized);
    }
  }

  private collectTargets(value: unknown, depth = 0): void {
    if (depth > 8 || this.toolPaths.size >= maxEvidencePaths) {
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        this.collectTargets(child, depth + 1);
      }
    } else if (isRecord(value)) {
      for (const [key, item] of Object.entries(value)) {
        if (/^(paths?|absolute_?path|file_?paths?|files?|target_?(files?|paths?)|notebook_?path|working_?directory|cwd)$/i.test(key)) {
          for (const candidate of Array.isArray(item) ? item : [item]) {
            this.addPath(this.toolPaths, candidate);
          }
        }
        this.collectTargets(item, depth + 1);
      }
    }
  }
}
