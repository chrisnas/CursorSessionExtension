import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PlanInfo, SessionInfo } from '../src/model';
import {
  bindPlans,
  computeStructuredKey,
  parsePlanDocument,
  planActivitiesFromTool,
  planReferencesFromPrompt,
  PlanScanner,
  comparePlansByRecency,
  planLastModifiedAt
} from '../src/plans';
import { workspaceFromRoots } from '../src/workspace';

describe('Cursor plans', () => {
  it('parses front matter and ignores todo status in the key', () => {
    const document = parsePlanDocument(
      [
        '---',
        'name: My Plan',
        'overview: Do the thing',
        'todos:',
        '  - id: step-1',
        '    content: First step',
        '    status: completed',
        'isProject: false',
        '---',
        '# Body'
      ].join('\n')
    );

    expect(document.name).toBe('My Plan');
    expect(document.body).toBe('# Body');
    expect(computeStructuredKey(document)).toBe(
      'name:My Plan\noverview:Do the thing\ntodo:step-1=First step'
    );
  });

  it('binds a plan to one creating session by structured content', () => {
    const workspace = workspaceFromRoots([String.raw`C:\repo`]);
    const activity = planActivitiesFromTool(
      'session-1',
      String.raw`C:\session.jsonl`,
      'CreatePlan',
      {
        name: 'My Plan',
        overview: 'Do the thing',
        plan: '# Body',
        todos: [{ id: 'step-1', content: 'First step' }]
      },
      1,
      true
    )[0]!;
    const session = sessionFixture('session-1', workspace, [activity]);
    const plan: PlanInfo = {
      catalogId: 'cursor:plan:my-plan',
      title: 'My Plan',
      path: String.raw`C:\Users\me\.cursor\plans\my.plan.md`,
      markdown: '# Body',
      structuredKey: activity.structuredKey,
      workspace: workspaceFromRoots([]),
      bindingEvidence: 'unavailable',
      bindingReason: 'unbound'
    };

    const bound = bindPlans([plan], [session])[0]!;
    expect(bound.boundSessionId).toBe(session.catalogId);
    expect(bound.workspace.key).toBe(workspace.key);
    expect(bound.bindingReason).toBe('structured-content');
  });

  it('leaves ambiguous ownership unbound', () => {
    const workspace = workspaceFromRoots([String.raw`C:\repo`]);
    const key = computeStructuredKey({
      name: 'Shared',
      overview: 'Same',
      todos: []
    });
    const activity = (id: string) => ({
      ...planActivitiesFromTool(
        id,
        `${id}.jsonl`,
        'CreatePlan',
        { name: 'Shared', overview: 'Same', todos: [] },
        1,
        true
      )[0]!,
      id
    });
    const plan: PlanInfo = {
      catalogId: 'cursor:plan:shared',
      title: 'Shared',
      path: path.join('C:\\', 'plans', 'shared.plan.md'),
      markdown: '',
      structuredKey: key,
      workspace: workspaceFromRoots([]),
      bindingEvidence: 'unavailable',
      bindingReason: 'unbound'
    };

    const bound = bindPlans(
      [plan],
      [
        sessionFixture('one', workspace, [activity('one')]),
        sessionFixture('two', workspace, [activity('two')])
      ]
    )[0]!;

    expect(bound.boundSessionId).toBeUndefined();
    expect(bound.bindingReason).toBe('ambiguous');
  });

  it('classifies current Cursor tool aliases conservatively', () => {
    const create = planActivitiesFromTool(
      'session',
      'session.jsonl',
      'create_plan',
      { name: 'Native', overview: 'Alias', todos: [] },
      1,
      true
    );
    const read = planActivitiesFromTool(
      'session',
      'session.jsonl',
      'read_file_v2',
      { path: String.raw`C:\plans\native.plan.md` },
      2,
      true
    );
    const write = planActivitiesFromTool(
      'session',
      'session.jsonl',
      'search_replace',
      { path: String.raw`C:\plans\native.plan.md` },
      3,
      true
    );
    const patch = planActivitiesFromTool(
      'session',
      'session.jsonl',
      'ApplyPatch',
      '*** Update File: C:\\plans\\native.plan.md',
      4,
      true
    );

    expect(create[0]?.kind).toBe('created');
    expect(read[0]?.kind).toBe('referenced');
    expect(write[0]?.kind).toBe('updated');
    expect(patch[0]?.kind).toBe('updated');
  });

  it('uses session plan activity timestamps when ranking recency', () => {
    const workspace = workspaceFromRoots([String.raw`C:\repo`]);
    const planPath = String.raw`C:\plans\active.plan.md`;
    const shape = { name: 'Active', overview: 'Plan', todos: [] as [] };
    const activity = planActivitiesFromTool(
      'session',
      'session.jsonl',
      'CreatePlan',
      shape,
      500,
      true
    )[0]!;
    const session = sessionFixture('session', workspace, [activity]);
    const plan: PlanInfo = {
      catalogId: 'cursor:plan:active',
      title: 'Active',
      path: planPath,
      markdown: '',
      modifiedAt: 100,
      structuredKey: computeStructuredKey(shape),
      workspace,
      bindingEvidence: 'unavailable',
      bindingReason: 'unbound'
    };

    expect(planLastModifiedAt(plan, [session])).toBe(500);
    const stale: PlanInfo = {
      catalogId: 'cursor:plan:stale',
      title: 'Stale',
      path: String.raw`C:\plans\stale.plan.md`,
      markdown: '',
      modifiedAt: 400,
      workspace,
      bindingEvidence: 'unavailable',
      bindingReason: 'unbound'
    };
    expect(comparePlansByRecency(plan, stale, [session])).toBeLessThan(0);
  });

  it('does not bind duplicate artifacts by structured content alone', () => {
    const workspace = workspaceFromRoots([String.raw`C:\repo`]);
    const activity = planActivitiesFromTool(
      'session',
      'session.jsonl',
      'CreatePlan',
      { name: 'Duplicate', overview: 'Same', todos: [] },
      1,
      true
    )[0]!;
    const session = sessionFixture('session', workspace, [activity]);
    const createPlan = (id: string, planPath: string): PlanInfo => ({
      catalogId: id,
      title: 'Duplicate',
      path: planPath,
      markdown: '',
      structuredKey: activity.structuredKey,
      workspace: workspaceFromRoots([]),
      bindingEvidence: 'unavailable',
      bindingReason: 'unbound'
    });

    const bound = bindPlans(
      [
        createPlan('plan:one', String.raw`C:\plans\one.plan.md`),
        createPlan('plan:two', String.raw`C:\plans\two.plan.md`)
      ],
      [session]
    );

    expect(bound.every(plan => plan.bindingReason === 'ambiguous')).toBe(
      true
    );
  });
});

describe('plan ownership and workspace evidence', () => {
  const repo = workspaceFromRoots([String.raw`C:\repo`]);
  const nested = workspaceFromRoots([String.raw`C:\repo\my src`]);
  const uuid = 'f7a1468f-72a9-4c07-b773-aa0db6395576';
  const plan: PlanInfo = {
    catalogId: 'cursor:plan:example',
    title: 'Example',
    path: String.raw`C:\plans\my example.plan.md`,
    markdown: '',
    structuredKey: computeStructuredKey({ name: 'Example', todos: [] }),
    workspace: workspaceFromRoots([]),
    bindingEvidence: 'unavailable',
    bindingReason: 'unbound'
  };
  const create = planActivitiesFromTool(
    'creator', 'creator.jsonl', 'CreatePlan', { name: plan.title }, 1
  );
  const edit = planActivitiesFromTool(
    'editor', 'editor.jsonl', 'edit_file_v2', { file_path: plan.path }, 2
  );
  const creator = sessionFixture('creator', repo, create);
  const editor = sessionFixture('editor', nested, edit);

  it('combines structured and explicit ownership and rejects disagreement', () => {
    const conflict = bindPlans([plan], [creator, editor])[0]!;
    expect(conflict.bindingReason).toBe('ambiguous');
    expect(conflict.boundSessionId).toBeUndefined();
    expect(conflict.workspaceInference).toBeUndefined();
    const sameSession = sessionFixture('editor', nested, [
      { ...create[0]!, nativeSessionId: 'editor' }, ...edit
    ]);
    expect(bindPlans([plan], [sameSession])[0]).toMatchObject({
      boundSessionId: editor.catalogId,
      bindingReason: 'explicit-path',
      bindingEvidence: 'observed'
    });
  });

  it('can disambiguate duplicate content by an independent explicit mutation', () => {
    const other = { ...plan, catalogId: 'other', path: 'C:\\plans\\other.plan.md' };
    const bound = bindPlans([plan, other], [creator, editor]);
    expect(bound.find(item => item.path === plan.path)?.boundSessionId)
      .toBe(editor.catalogId);
    expect(bound.find(item => item.path === other.path)?.bindingReason)
      .toBe('ambiguous');
  });

  it('ignores failed mutations, deletes, reads and mentions in write or patch bodies', () => {
    const activities = [
      ...planActivitiesFromTool('s', 's.jsonl', 'DeleteFile', { path: plan.path }, 3),
      ...planActivitiesFromTool('s', 's.jsonl', 'ReadFile', { path: plan.path }, 4),
      ...planActivitiesFromTool('s', 's.jsonl', 'Write', {
        path: 'C:\\repo\\notes.md', content: plan.path
      }, 5),
      ...planActivitiesFromTool('s', 's.jsonl', 'ApplyPatch', {
        patch: `*** Delete File: ${plan.path}\n*** Update File: C:\\notes.md\n+${plan.path}`
      }, 6)
    ];
    expect(activities.map(item => item.kind)).toEqual(Array(4).fill('referenced'));
    const session = sessionFixture('s', repo, [
      ...activities,
      ...planActivitiesFromTool('s', 's.jsonl', 'Write', { path: plan.path }, 7, false),
      ...planActivitiesFromTool('s', 's.jsonl', 'CreatePlan', { name: plan.title }, 8, false)
    ]);
    const orphan = bindPlans([plan], [session])[0]!;
    expect(orphan.bindingReason).toBe('unbound');
    expect(orphan.workspaceInference).toBeUndefined();
    expect(planLastModifiedAt(plan, [session])).toBe(0);
  });

  it('recognizes only actual patch targets as updates', () => {
    const changes = planActivitiesFromTool('s', 's.jsonl', 'ApplyPatch', {
      input: `*** Add File: ${plan.path}\n+See C:\\plans\\other.plan.md`
    }, 1);
    expect(changes).toMatchObject([
      { kind: 'updated', planPath: plan.path },
      { kind: 'referenced', planPath: 'C:\\plans\\other.plan.md' }
    ]);
  });

  it('uses only a leading UUID comment as a session hint, without binding', () => {
    const session = sessionFixture(uuid, repo, []);
    const markdown = `\uFEFF<!-- ${uuid.toUpperCase()} -->\n# Title`;
    const orphan = bindPlans([{ ...plan, markdown }], [session])[0]!;
    expect(orphan.workspaceInference?.workspace).toEqual(repo);
    expect(orphan.workspace).toBe(plan.workspace);
    expect(orphan.boundSessionId).toBeUndefined();
    expect(bindPlans([{ ...plan, markdown: `Text ${markdown}` }], [session])[0]
      ?.workspaceInference).toBeUndefined();
  });

  it.each([
    '[source](C:\\repo\\my src\\file.ts)',
    '`C:/repo/my src/file.ts`',
    'file:///c%3A/repo/my%20src/file.ts'
  ])('infers the most specific known root from %s', markdown => {
    const orphan = bindPlans([{ ...plan, markdown }], [
      sessionFixture('s', repo, []), sessionFixture('t', nested, [])
    ])[0]!;
    expect(orphan.workspaceInference?.workspace).toEqual(nested);
    expect(orphan.workspaceInference?.evidence).toHaveLength(1);
    expect(orphan.workspace).toBe(plan.workspace);
  });

  it('uses prompt attachments for display only and deduplicates paths', () => {
    const uri = 'file:///c%3A/plans/my%20example.plan.md';
    const attachment = `<code_selection path="${uri}">`;
    const references = planReferencesFromPrompt(
      's', 's.jsonl', attachment, 5
    );
    expect(references).toMatchObject([{
      kind: 'referenced', supportsWorkspaceInference: true, timestamp: 5
    }]);
    expect(planReferencesFromPrompt(
      's', 's.jsonl', `${attachment} See ${plan.path}`, 5
    )).toHaveLength(1);
    const session = sessionFixture('s', repo, references);
    const orphan = bindPlans([plan], [session])[0]!;
    expect(orphan.workspaceInference?.workspace).toEqual(repo);
    expect(orphan.bindingReason).toBe('unbound');
    expect(orphan.workspace).toBe(plan.workspace);
    expect(bindPlans([orphan], [editor, session])[0]?.workspaceInference)
      .toBeUndefined();
  });

  it('accepts escaped paths but not relative names or malformed file URIs', () => {
    const text = String.raw`C:\\plans\\one.plan.md /plans/two.plan.md
      file:\/\/\/c%3A\/plans\/three.plan.md
      file:///bad%ZZ.plan.md and relative.plan.md`;
    const references = planReferencesFromPrompt('s', 's.jsonl', text, undefined);
    expect(references.map(item => item.planPath?.toLowerCase())).toEqual([
      'c:\\plans\\one.plan.md', '/plans/two.plan.md', 'c:\\plans\\three.plan.md'
    ]);
  });

  it('declines conflicting signals, tied roots and partial path prefixes', () => {
    const reference = planReferencesFromPrompt('s', 's.jsonl', plan.path, 1);
    const root = sessionFixture(uuid, repo, []);
    const child = sessionFixture('s', nested, reference);
    const multi = workspaceFromRoots([...repo.roots, 'C:\\other']);
    const file = '`C:\\repo\\src.ts`';
    for (const [markdown, sessions] of [
      [`<!-- ${uuid} -->`, [root, child]],
      [file, [root, child]],
      [file, [root, sessionFixture('multi', multi, [])]],
      ['`C:\\repository\\file.ts`', [root]],
      [`${file} [other](C:/repo/my src/file.ts)`, [root, sessionFixture('t', nested, [])]]
    ] as const) {
      expect(bindPlans([{ ...plan, markdown }], sessions)[0]?.workspaceInference)
        .toBeUndefined();
    }
  });

  it('preserves an observed workspace even when a prompt indicates another', () => {
    const references = planReferencesFromPrompt('s', 's.jsonl', plan.path, 1);
    const orphan = bindPlans(
      [{ ...plan, workspace: nested }], [sessionFixture('s', repo, references)]
    )[0]!;
    expect(orphan.workspace).toBe(nested);
    expect(orphan.workspaceInference).toBeUndefined();
  });
});

describe('plan scan cancellation', () => {
  it('propagates cancellation before and during enumeration', async () => {
    const scanner = new PlanScanner(__dirname, {
      maxSqliteRows: 100, maxValueBytes: 1024, maxTranscriptBytes: 1024
    });
    const controller = new AbortController();
    const pending = scanner.scan(controller.signal);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    await expect(scanner.scan(controller.signal)).rejects.toBe(controller.signal.reason);
    await expect(scanner.scan()).resolves.toMatchObject({ complete: true });
  });
});

function sessionFixture(
  id: string,
  workspace: ReturnType<typeof workspaceFromRoots>,
  activities: SessionInfo['planActivities']
): SessionInfo {
  return {
    catalogId: `cursor:${id}`,
    nativeId: id,
    title: id,
    sessionKind: 'main',
    workspace,
    transcriptPaths: [],
    selectedInStore: false,
    hasContent: true,
    planActivities: activities,
    metadata: {}
  };
}
