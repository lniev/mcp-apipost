import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api-client/index.js', () => ({
  getTeamList: vi.fn(),
  getProjectList: vi.fn()
}));

import { getProjectList, getTeamList } from '../api-client/index.js';
import type { Project } from '../types/index.js';

let workspace: typeof import('./index.js');

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  workspace = await import('./index.js');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('initWorkspace', () => {
  it('默认选择第一个团队和第一个项目', async () => {
    vi.mocked(getTeamList).mockResolvedValue([
      { team_id: 't1', name: 'Team1' },
      { team_id: 't2', name: 'Team2' }
    ]);
    vi.mocked(getProjectList).mockResolvedValue([{ project_id: 'p1', name: 'Proj1' }]);

    const ws = await workspace.initWorkspace();

    expect(ws).toEqual({ teamId: 't1', teamName: 'Team1', projectId: 'p1', projectName: 'Proj1' });
    expect(workspace.getCurrentWorkspace()).toEqual(ws);
    expect(getProjectList).toHaveBeenCalledWith('t1');
  });

  it('无团队时抛错', async () => {
    vi.mocked(getTeamList).mockResolvedValue([]);

    await expect(workspace.initWorkspace()).rejects.toThrow('未找到任何团队');
  });

  it('无项目时抛错', async () => {
    vi.mocked(getTeamList).mockResolvedValue([{ team_id: 't1', name: 'Team1' }]);
    vi.mocked(getProjectList).mockResolvedValue([]);

    await expect(workspace.initWorkspace()).rejects.toThrow('未找到任何项目');
  });
});

describe('switchWorkspace', () => {
  it('通过 team_id + project_id 切换', async () => {
    vi.mocked(getTeamList).mockResolvedValue([
      { team_id: 't1', name: 'Team1' },
      { team_id: 't2', name: 'Team2' }
    ]);
    vi.mocked(getProjectList).mockResolvedValue([{ project_id: 'p1', name: 'Proj1' }]);

    const ws = await workspace.switchWorkspace('t2', 'p1');

    expect(ws).toEqual({ teamId: 't2', teamName: 'Team2', projectId: 'p1', projectName: 'Proj1' });
  });

  it('通过 team_name + project_name 切换', async () => {
    vi.mocked(getTeamList).mockResolvedValue([{ team_id: 't1', name: 'Team1' }]);
    vi.mocked(getProjectList).mockResolvedValue([{ project_id: 'p1', name: 'Proj1' }]);

    const ws = await workspace.switchWorkspace(undefined, undefined, 'Team1', 'Proj1');

    expect(ws.teamId).toBe('t1');
    expect(ws.projectId).toBe('p1');
  });

  it('缺少参数时抛错', async () => {
    await expect(workspace.switchWorkspace()).rejects.toThrow('切换工作空间需要提供');
  });

  it('团队名找不到时抛错', async () => {
    vi.mocked(getTeamList).mockResolvedValue([{ team_id: 't1', name: 'Team1' }]);

    await expect(workspace.switchWorkspace(undefined, undefined, 'Nope', undefined)).rejects.toThrow('未找到团队');
  });

  it('项目 ID 找不到时抛错', async () => {
    vi.mocked(getTeamList).mockResolvedValue([{ team_id: 't1', name: 'Team1' }]);
    vi.mocked(getProjectList).mockResolvedValue([{ project_id: 'p1', name: 'Proj1' }]);

    await expect(workspace.switchWorkspace('t1', 'p-missing')).rejects.toThrow('未找到项目 ID');
  });
});

describe('工作空间并发初始化', () => {
  const teams = [{ team_id: 't1', name: 'Default' }, { team_id: 't2', name: 'Selected' }];
  const defaults = [{ project_id: 'p1', name: 'Default' }];
  const selected = [{ project_id: 'p2', name: 'Selected' }];

  it('后台预热和十个并发调用共享同一个初始化任务', async () => {
    const project = deferred<Project[]>();
    vi.mocked(getTeamList).mockResolvedValue(teams);
    vi.mocked(getProjectList).mockReturnValue(project.promise);

    expect(workspace.getWorkspaceState()).toBe('idle');
    const warmup = workspace.initWorkspace();
    const calls = Array.from({ length: 10 }, () => workspace.initWorkspace());

    expect(workspace.getWorkspaceState()).toBe('initializing');
    expect(calls.every(call => call === warmup)).toBe(true);
    project.resolve(defaults);
    const results = await Promise.all([warmup, ...calls]);

    expect(getTeamList).toHaveBeenCalledTimes(1);
    expect(getProjectList).toHaveBeenCalledTimes(1);
    expect(results.every(result => result.projectId === 'p1')).toBe(true);
    expect(workspace.getWorkspaceState()).toBe('ready');
    await workspace.initWorkspace();
    expect(getTeamList).toHaveBeenCalledTimes(1);
  });

  it('默认初始化完成较晚时不得覆盖主动切换的项目', async () => {
    const project = deferred<Project[]>();
    vi.mocked(getTeamList).mockResolvedValue(teams);
    vi.mocked(getProjectList).mockImplementation(teamId =>
      teamId === 't1' ? project.promise : Promise.resolve(selected));

    const warmup = workspace.initWorkspace();
    await workspace.switchWorkspace('t2', 'p2');
    expect(workspace.getWorkspaceState()).toBe('ready');

    project.resolve(defaults);
    await expect(warmup).resolves.toMatchObject({ projectId: 'p2' });
    expect(workspace.getCurrentWorkspace()?.projectId).toBe('p2');
    expect((await workspace.initWorkspace()).projectId).toBe('p2');
  });

  it('后台初始化失败也不影响已经切换成功的项目', async () => {
    const project = deferred<Project[]>();
    vi.mocked(getTeamList).mockResolvedValue(teams);
    vi.mocked(getProjectList).mockImplementation(teamId =>
      teamId === 't1' ? project.promise : Promise.resolve(selected));

    const warmup = workspace.initWorkspace();
    await workspace.switchWorkspace('t2', 'p2');
    project.reject(new Error('timeout'));
    await expect(warmup).resolves.toMatchObject({ projectId: 'p2' });
    expect(workspace.getWorkspaceState()).toBe('ready');
  });

  it('共享初始化失败后清除任务，下一次调用可以重试', async () => {
    vi.mocked(getTeamList).mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(teams);
    vi.mocked(getProjectList).mockResolvedValue(defaults);

    const first = workspace.initWorkspace();
    const second = workspace.initWorkspace();
    const results = await Promise.allSettled([first, second]);
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
    expect(getTeamList).toHaveBeenCalledTimes(1);
    expect(workspace.getWorkspaceState()).toBe('failed');

    await expect(workspace.initWorkspace()).resolves.toMatchObject({ projectId: 'p1' });
    expect(getTeamList).toHaveBeenCalledTimes(2);
    expect(workspace.getWorkspaceState()).toBe('ready');
  });
});
