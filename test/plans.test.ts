import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PlanInfo, SessionInfo } from '../src/model';
import {
  bindPlans,
  computeStructuredKey,
  parsePlanDocument,
  planActivitiesFromTool,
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
