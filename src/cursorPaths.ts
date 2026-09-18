import os from 'node:os';
import path from 'node:path';
import type { DiscoveryLimits } from './model';

export interface CursorPaths {
  userProfile: string;
  applicationData: string;
  projectsRoot: string;
  plansRoot: string;
  userDataRoot: string;
  globalDatabase: string;
  globalStorageRoot: string;
  workspaceStorageRoot: string;
}

export function defaultCursorPaths(
  environment: NodeJS.ProcessEnv = process.env
): CursorPaths {
  const userProfile =
    environment['USERPROFILE'] ?? environment['HOME'] ?? os.homedir();
  const applicationData =
    environment['APPDATA'] ??
    path.join(userProfile, 'AppData', 'Roaming');
  const userDataRoot = path.join(applicationData, 'Cursor', 'User');
  const globalStorageRoot = path.join(userDataRoot, 'globalStorage');
  return {
    userProfile,
    applicationData,
    projectsRoot: path.join(userProfile, '.cursor', 'projects'),
    plansRoot: path.join(userProfile, '.cursor', 'plans'),
    userDataRoot,
    globalDatabase: path.join(globalStorageRoot, 'state.vscdb'),
    globalStorageRoot,
    workspaceStorageRoot: path.join(userDataRoot, 'workspaceStorage')
  };
}

export function discoveryLimitsFromConfiguration(
  getNumber: (name: string, fallback: number) => number
): DiscoveryLimits {
  return {
    maxSqliteRows: clamp(
      getNumber('maxSqliteRows', 100_000),
      1_000,
      1_000_000
    ),
    maxValueBytes: clamp(
      getNumber('maxValueBytes', 8 * 1024 * 1024),
      64 * 1024,
      64 * 1024 * 1024
    ),
    maxTranscriptBytes: 64 * 1024 * 1024
  };
}

function clamp(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) {
    return minimum;
  }
  return Math.max(minimum, Math.min(maximum, Math.floor(value)));
}
