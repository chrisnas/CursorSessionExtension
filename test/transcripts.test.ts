import { appendFile, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TranscriptCatalogReader } from '../src/transcripts';

const temporary: string[] = [];

async function fixture(maxTranscriptBytes = 1_000_000, maxValueBytes = 100_000) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cursor-transcript-'));
  temporary.push(root);
  const directory = path.join(root, 'project', 'agent-transcripts');
  await mkdir(directory, { recursive: true });
  return {
    root,
    directory,
    file: path.join(directory, 'main.jsonl'),
    reader: new TranscriptCatalogReader(root, {
      maxSqliteRows: 1_000, maxValueBytes, maxTranscriptBytes
    })
  };
}

function lines(...rows: unknown[]): string {
  return rows.map(row => JSON.stringify(row) + '\n').join('');
}

afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map(item =>
      rm(item, { recursive: true, force: true })
    )
  );
});

describe('Cursor transcript catalog', () => {
  it('discovers nested transcripts and incrementally observes appended plan activity', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cursor-transcript-'));
    temporary.push(root);
    const projectsRoot = path.join(root, '.cursor', 'projects');
    const directory = path.join(
      projectsRoot,
      'c--repo',
      'agent-transcripts',
      'session-1'
    );
    await mkdir(directory, { recursive: true });
    const transcript = path.join(directory, 'session-1.jsonl');
    const subagents = path.join(directory, 'subagents');
    await mkdir(subagents);
    await writeFile(
      transcript,
      `${JSON.stringify({
        role: 'user',
        workspace_roots: [String.raw`C:\repo`],
        message: {
          content: [{ type: 'text', text: '<user_query>Make a plan</user_query>' }]
        }
      })}\n`,
      'utf8'
    );
    await writeFile(
      path.join(subagents, 'child-1.jsonl'),
      `${JSON.stringify({
        role: 'assistant',
        message: {
          content: [{ type: 'text', text: 'Subagent result' }]
        }
      })}\n`,
      'utf8'
    );

    const reader = new TranscriptCatalogReader(projectsRoot, {
      maxSqliteRows: 1_000,
      maxValueBytes: 1_000_000,
      maxTranscriptBytes: 1_000_000
    });
    const initial = await reader.scan();
    expect(initial.items).toHaveLength(1);
    expect(initial.items[0]?.title).toBe('Make a plan');
    expect(initial.items[0]?.sessionKind).toBe('main');
    expect(
      initial.items[0]?.metadata['cursor.childSessionIds']
    ).toBe('child-1');
    expect(initial.items[0]?.transcriptPaths).toHaveLength(2);

    await appendFile(
      transcript,
      `${JSON.stringify({
        role: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              name: 'CreatePlan',
              input: {
                name: 'My Plan',
                overview: 'Test',
                plan: '# Body',
                todos: []
              }
            }
          ]
        }
      })}\n`,
      'utf8'
    );

    const updated = await reader.scan();
    expect(updated.items[0]?.planActivities).toHaveLength(1);
    expect(updated.items[0]?.planActivities[0]?.structuredKey).toBe(
      'name:My Plan\noverview:Test'
    );
  });

  it('keeps prefix, tail and appended records plus warnings over cache hits', async () => {
    const { file, reader } = await fixture(320);
    await writeFile(file, lines(
      { role: 'user', content: 'First prompt', model: 'old' },
      { role: 'assistant', content: 'x'.repeat(500) },
      { toolName: 'CreatePlan', input: { name: 'Latest' }, model_id: 'new' }
    ));
    const first = await reader.scan();
    expect(first.complete).toBe(false);
    expect(first.items[0]).toMatchObject({ title: 'First prompt', model: 'new' });
    expect(first.items[0]?.planActivities).toHaveLength(1);
    expect(first.warnings.join()).toContain('prefix');
    expect(await reader.scan()).toEqual(first);
    await appendFile(file, lines({ unifiedMode: 'agent' }));
    const next = await reader.scan();
    expect(next.complete).toBe(false);
    expect(next.warnings).toEqual(first.warnings);
    expect(next.items[0]).toMatchObject({ title: 'First prompt', mode: 'agent' });
    expect(next.items[0]?.planActivities).toHaveLength(1);
  });

  it('keeps permanent record warnings but clears a repaired partial line', async () => {
    const { file, reader } = await fixture(4096, 80);
    await writeFile(file, '{"role":"user","content":"Hi');
    const partial = await reader.scan();
    expect(partial.complete).toBe(false);
    expect(await reader.scan()).toEqual(partial);
    await appendFile(file, '"}');
    const repaired = await reader.scan();
    expect(repaired).toMatchObject({ complete: true, warnings: [] });
    expect(repaired.items[0]?.title).toBe('Hi');
    await appendFile(file, `\ninvalid\n[]\n${'x'.repeat(100)}`);
    const bad = await reader.scan();
    expect(bad.complete).toBe(false);
    expect(bad.warnings).toHaveLength(3);
    expect(await reader.scan()).toEqual(bad);
    await appendFile(file, lines({ model: 'still oversized' }, { mode: 'ask' }));
    const next = await reader.scan();
    expect(next.complete).toBe(false);
    expect(next.warnings).toEqual(bad.warnings);
    expect(next.items[0]?.model).toBeUndefined();
    expect(next.items[0]?.mode).toBe('ask');
  });

  it('retains only the affected file on unreadable enumeration or a corrupt rewrite', async () => {
    const { file, directory, reader, root } = await fixture();
    await writeFile(file, lines({ role: 'user', content: 'Original' }));
    await reader.scan();
    await writeFile(file, '{');
    const corrupt = await reader.scan();
    expect(corrupt.complete).toBe(false);
    expect(corrupt.items[0]?.title).toBe('Original');
    await rename(directory, path.join(root, 'saved'));
    await writeFile(directory, 'not a directory');
    const other = path.join(root, 'second', 'agent-transcripts');
    await mkdir(other, { recursive: true });
    await writeFile(path.join(other, 'other.jsonl'), lines({ role: 'user', content: 'Current' }));
    const failed = await reader.scan();
    expect(failed.complete).toBe(false);
    expect(failed.warnings.join()).toContain('enumerate');
    expect(failed.items.map(item => item.title).sort()).toEqual(['Current', 'Original']);
  });

  it('correlates later failures by ID without mutating earlier scans or adjacent calls', async () => {
    const { file, reader } = await fixture();
    await writeFile(file, lines(
      { role: 'user', content: 'Plan' },
      { role: 'assistant', message: { content: [
        { type: 'tool-call', id: 'a', tool_name: 'CreatePlan', arguments: { name: 'A' } },
        { type: 'tool_call', toolCallId: 'b', name: 'CreatePlan', input: { name: 'B' } }
      ] } },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: 'ok' }] },
      { role: 'assistant', tool_name: 'CreatePlan', tool_input: { name: 'C' }, tool_call_id: 'c' },
      { role: 'user', content: 'Another plan' },
      { toolName: 'CreatePlan', toolInput: { name: 'D' }, isAborted: true }
    ));
    const before = (await reader.scan()).items[0]!.planActivities;
    expect(before.map(item => item.successful)).toEqual([true, true, true, false]);
    expect(before.map(item => item.turnNumber)).toEqual([1, 1, 1, 2]);
    await appendFile(file, lines(
      { role: 'user', message: { content: [
        { type: 'tool-result', tool_use_id: 'a', id: 'result-a', is_error: true }
      ] } },
      { type: 'tool_result', toolCallId: 'c', status: 'rejected' }
    ).trimEnd());
    const after = await reader.scan();
    expect(after.items[0]?.planActivities.map(item => item.successful))
      .toEqual([false, true, false, false]);
    expect(before[0]?.successful).toBe(true);
    await appendFile(file, '\n');
    expect((await reader.scan()).items[0]?.planActivities).toEqual(after.items[0]?.planActivities);
  });

  it('uses raw prompt plan references and clean query text, latest metadata and block timestamps', async () => {
    const { file, reader } = await fixture();
    const plan = String.raw`C:\plans\example.plan.md`;
    await writeFile(file, lines(
      { role: 'user', content: [
        { type: 'tool_result', content: 'Not the title' },
        { type: 'text', text: '[REDACTED]' }
      ] },
      { role: 'user', content: `<attached_files>${plan}</attached_files>` +
          '<user_query>First</user_query><user_query>second',
        model: 'old', mode: 'old', time: 1_700_000_000 },
      { role: 'assistant', message: {
        model_id: 'last', unifiedMode: 'plan', blocks: [
          { type: 'tool_use', name: 'CreatePlan', input: { name: 'A' }, time: 1_700_000_012 }
        ]
      } }
    ));
    const session = (await reader.scan()).items[0]!;
    expect(session).toMatchObject({
      title: 'First second', model: 'last', mode: 'plan',
      startedAt: 1_700_000_000_000, lastActivity: 1_700_000_012_000
    });
    expect(session.metadata['cursor.timestampProvenance']).toBeUndefined();
    expect(session.planActivities).toMatchObject([
      { kind: 'referenced', planPath: plan, sourceSessionId: 'main', turnNumber: 1 },
      { kind: 'created', timestamp: 1_700_000_012_000, turnNumber: 1 }
    ]);
  });

  it('separates explicit roots, incidental paths, and child activity', async () => {
    const { file, directory, reader, root } = await fixture();
    const left = path.join(root, 'left');
    const right = path.join(root, 'right');
    const incidental = path.join(root, 'incidental');
    const target = path.join(root, 'target.ts');
    const promptPath = path.join(root, 'prompt.ts');
    await writeFile(file, lines(
      { role: 'user', content: `Open "${promptPath}"`, cwd: incidental,
        workspace_roots: [left, { fsPath: right }, 'relative'] },
      { toolName: 'ReadFile', input: { file_path: target } }
    ));
    const children = path.join(directory, 'main', 'subagents');
    await mkdir(children, { recursive: true });
    const child = path.join(children, 'child.jsonl');
    await writeFile(child, lines(
      { toolName: 'ReadFile', input: { path: path.join(root, 'ignored.ts') } },
      { toolName: 'CreatePlan', input: { name: 'Child' } }
    ));
    const session = (await reader.scan()).items[0]!;
    expect(session.workspace.roots).toEqual([left, right]);
    expect(session.metadata).toMatchObject({
      'cursor.workspaceResolution': 'explicit-workspace-roots',
      'cursor.observedRoots': JSON.stringify([incidental]),
      'cursor.toolPaths': JSON.stringify([target]),
      'cursor.promptPaths': JSON.stringify([promptPath]),
      'cursor.timestampProvenance': 'derived-file-last-write-time'
    });
    expect(session.lastActivity).toBe(Math.max((await stat(file)).mtimeMs, (await stat(child)).mtimeMs));
    expect(session.planActivities).toMatchObject([
      { nativeSessionId: 'main', sourceSessionId: 'child', turnNumber: 1 }
    ]);
    await appendFile(file, lines({ timestamp: 1_700_000_000 }));
    expect((await reader.scan()).items[0]?.lastActivity).toBe(1_700_000_000_000);
  });

  it('does not turn unrelated incidental directories into a multi-root workspace', async () => {
    const { file, reader, root } = await fixture();
    await writeFile(file, lines(
      { cwd: root, workspaceRoots: ['relative'] },
      { working_directory: path.join(root, 'elsewhere') }
    ));
    const session = (await reader.scan()).items[0]!;
    expect(session.workspace.kind).toBe('unknown');
    expect(session.metadata['cursor.workspaceResolution']).toBeUndefined();
    expect(JSON.parse(session.metadata['cursor.observedRoots']!)).toHaveLength(2);
  });

  it.runIf(process.platform === 'win32')('prefers a real decoded project over a tool cwd', async () => {
    const { root, reader } = await fixture();
    const project = root.replace(/:/g, '').replace(/\\/g, '-');
    const directory = path.join(root, project, 'agent-transcripts');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'decoded.jsonl'), lines({
      role: 'user', content: 'Hello', cwd: path.join(root, 'subfolder')
    }));
    const session = (await reader.scan()).items[0]!;
    expect(session.workspace.roots[0]?.toLowerCase()).toBe(root.toLowerCase());
    expect(session.metadata['cursor.workspaceResolution']).toBeUndefined();
  });

  it('limits target evidence and accepts function arguments and nested aborted results', async () => {
    const { file, reader, root } = await fixture();
    await writeFile(file, lines(
      { role: 'assistant', message: { tool_calls: [
        { id: 'call', function: { name: 'CreatePlan', arguments: '{"name":"Plan"}' } }
      ] } },
      { role: 'tool', message: { tool_call_id: 'call', result: { status: 'aborted' } } },
      { toolName: 'ReadFile', input: {
        target_paths: Array.from({ length: 100 }, (_, i) => path.join(root, `${i}.ts`))
      } }
    ));
    const session = (await reader.scan()).items[0]!;
    expect(session.planActivities).toMatchObject([{ successful: false }]);
    expect(JSON.parse(session.metadata['cursor.toolPaths']!)).toHaveLength(64);
  });

  it('emits disjoint session batches and honors cancellation between them', async () => {
    const { reader, directory } = await fixture();
    await Promise.all(Array.from({ length: 35 }, (_, i) =>
      writeFile(path.join(directory, `${i}.jsonl`), lines({ role: 'user', content: `Title ${i}` }))
    ));
    const controller = new AbortController();
    await expect(reader.scan(controller.signal, () => controller.abort()))
      .rejects.toMatchObject({ name: 'AbortError' });
    const batches: string[][] = [];
    const result = await reader.scan(undefined, batch => batches.push(batch.map(item => item.nativeId)));
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat().sort()).toEqual(result.items.map(item => item.nativeId).sort());
  });
});
