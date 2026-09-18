import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TranscriptCatalogReader } from '../src/transcripts';

const temporary: string[] = [];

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
});
