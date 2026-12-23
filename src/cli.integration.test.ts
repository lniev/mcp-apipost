import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const cli = resolve('dist/cli.js');
const entry = resolve('dist/index.js');
const fixture = { target_id: 'a1', name: 'Test', url: '/test', method: 'GET', request: {}, response: {} };

interface RpcResponse {
  jsonrpc: '2.0';
  id?: number;
  result?: { isError?: boolean; content?: Array<{ text: string }>; tools?: unknown[] };
  error?: unknown;
}

let home: string;
let http: Server;
let host: string;
let holdDefault: boolean;
let failDefault: boolean;
let pending: ServerResponse[];
let requests: Array<{ path: string; projectId: string | null; token: string | string[] | undefined }>;
let children: ChildProcessWithoutNullStreams[];

function reply(res: ServerResponse, data: unknown, code = 0) {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ code, data, msg: code === 0 ? undefined : 'fixture failure' }));
}

function releaseDefault() {
  holdDefault = false;
  for (const res of pending.splice(0)) reply(res, [{ project_id: 'p1', name: 'Default' }]);
}

function count(path: string) {
  return requests.filter(r => r.path === path).length;
}

function childEnv(withToken: boolean): NodeJS.ProcessEnv {
  const env = { ...process.env, HOME: home, USERPROFILE: home, NO_PROXY: '127.0.0.1,localhost' };
  for (const key of Object.keys(env)) {
    if (key.startsWith('APIPOST_') || key === 'VITEST') delete (env as NodeJS.ProcessEnv)[key];
  }
  return withToken ? { ...env, APIPOST_HOST: host, APIPOST_TOKEN: 'fixture-token' } : env;
}

function start(file: string, args: string[], withToken = true) {
  const child = spawn(process.execPath, [file, ...args], {
    cwd: home,
    env: childEnv(withToken),
    stdio: ['pipe', 'pipe', 'pipe']
  });
  // Tests terminate their own child processes; a closed pipe must not leak an unhandled error.
  child.stdin.on('error', () => {});
  children.push(child);
  return child;
}

class RpcSession {
  private id = 0;
  private responses = new Map<number, RpcResponse>();
  readonly invalid: string[] = [];
  stderr = '';

  constructor(readonly child: ChildProcessWithoutNullStreams) {
    child.stderr.setEncoding('utf8').on('data', data => { this.stderr += data; });
    createInterface({ input: child.stdout }).on('line', line => {
      try {
        const response = JSON.parse(line) as RpcResponse;
        if (response.jsonrpc !== '2.0') throw new Error('not JSON-RPC');
        if (typeof response.id === 'number') this.responses.set(response.id, response);
      } catch {
        this.invalid.push(line);
      }
    });
  }

  notify(method: string) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  }

  async request(method: string, params: Record<string, unknown> = {}) {
    const id = ++this.id;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    await vi.waitFor(() => {
      expect(this.invalid).toEqual([]);
      expect(this.responses.has(id), this.stderr).toBe(true);
    }, { timeout: 3000, interval: 10 });
    const response = this.responses.get(id)!;
    expect(response.error, this.stderr).toBeUndefined();
    return response.result!;
  }

  async initialize() {
    await this.request('initialize', {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'stdio-test', version: '1' }
    });
    this.notify('notifications/initialized');
  }

  call(name: string, args: Record<string, unknown> = {}) {
    return this.request('tools/call', { name, arguments: args });
  }
}

beforeAll(() => {
  // Also works when contributors run npm test without a previous npm run build.
  execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc')], { timeout: 30_000 });
}, 35_000);

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'apipost-stdio-test-'));
  requests = [];
  children = [];
  pending = [];
  holdDefault = false;
  failDefault = false;
  http = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    requests.push({ path: url.pathname, projectId: url.searchParams.get('project_id'), token: req.headers['api-token'] });
    req.resume();
    switch (url.pathname) {
      case '/open/team/list':
        if (failDefault) {
          failDefault = false;
          reply(res, null, 1);
        } else {
          reply(res, [{ team_id: 't1', name: 'Default' }, { team_id: 't2', name: 'Selected' }]);
        }
        break;
      case '/open/project/list':
        if (url.searchParams.get('team_id') === 't2') reply(res, [{ project_id: 'p2', name: 'Selected' }]);
        else if (holdDefault) pending.push(res);
        else reply(res, [{ project_id: 'p1', name: 'Default' }]);
        break;
      case '/open/apis/list': reply(res, { list: [fixture] }); break;
      case '/open/apis/details': reply(res, { list: [fixture] }); break;
      case '/open/apis/create': reply(res, { target_id: 'test-created' }); break;
      default: res.writeHead(404).end();
    }
  });
  await new Promise<void>(done => http.listen(0, '127.0.0.1', done));
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('fixture listen failed');
  host = 'http://127.0.0.1:' + address.port;
});

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = new Promise<void>(done => child.once('close', () => done()));
    child.kill();
    await exited;
  }
  http.closeAllConnections();
  await new Promise<void>(done => http.close(() => done()));
  await rm(home, { recursive: true, force: true });
});

describe('compiled MCP stdio subprocesses', () => {
  for (const [file, args] of [[cli, ['start']], [entry, []]] as const) {
    it('快速握手、并发预热、严格 JSON-RPC 输出: ' + file.split('/').pop(), async () => {
      holdDefault = true;
      const rpc = new RpcSession(start(file, [...args]));
      await rpc.initialize(); // default project HTTP response is still blocked
      await vi.waitFor(() => expect(count('/open/project/list')).toBe(1), { timeout: 3000 });
      const listed = await rpc.request('tools/list');
      expect(listed.tools).toHaveLength(10);

      const current = await rpc.call('apipost_workspace', { action: 'current' });
      expect(current.content?.[0].text).toContain('工作空间正在初始化');

      const calls = Array.from({ length: 10 }, () => rpc.call('apipost_list'));
      // A subsequent independent request confirms the server keeps processing while preheat is pending.
      await rpc.request('tools/list');
      releaseDefault();
      const results = await Promise.all(calls);
      expect(results.every(result => !result.isError)).toBe(true);
      expect(count('/open/team/list')).toBe(1);
      expect(count('/open/project/list')).toBe(1);

      const created = await rpc.call('apipost_smart_create', {
        name: 'Fixture', method: 'POST', url: '/fixture',
        body: JSON.stringify([{ key: 'id', desc: 'ID', type: 'integer', example: 1 }])
      });
      expect(created.isError).toBeFalsy();
      expect(created.content?.[0].text).toContain('API创建成功');
      const detail = await rpc.call('apipost_detail', { target_id: 'a1' });
      expect(detail.isError).toBeFalsy();
      expect(rpc.invalid).toEqual([]);
    });
  }

  it('主动切换优先于仍在执行的后台预热', async () => {
    holdDefault = true;
    const rpc = new RpcSession(start(cli, ['start']));
    await rpc.initialize();
    await vi.waitFor(() => expect(count('/open/project/list')).toBe(1), { timeout: 3000 });
    const switched = await rpc.call('apipost_workspace', { action: 'switch', team_id: 't2', project_id: 'p2' });
    expect(switched.content?.[0].text).toContain('切换成功');
    releaseDefault();
    await vi.waitFor(() => expect(rpc.stderr).toContain('工作空间预初始化完成'));
    await rpc.call('apipost_list');
    expect(requests.filter(r => r.path === '/open/apis/list').at(-1)?.projectId).toBe('p2');
  });

  it('后台初始化失败后首次业务调用重试', async () => {
    failDefault = true;
    const rpc = new RpcSession(start(cli, ['start']));
    await rpc.initialize();
    await vi.waitFor(() => expect(rpc.stderr).toContain('工作空间预初始化失败'));
    const result = await rpc.call('apipost_list');
    expect(result.isError).toBeFalsy();
    expect(count('/open/team/list')).toBe(2);
  });

  it('真实 HTTP 预热超时后可以重试，不会永久等待', async () => {
    holdDefault = true;
    const rpc = new RpcSession(start(cli, ['start']));
    await rpc.initialize();
    await vi.waitFor(() => expect(rpc.stderr).toContain('timeout of 15000ms exceeded'), { timeout: 20_000, interval: 50 });
    holdDefault = false;
    pending = [];
    const result = await rpc.call('apipost_list');
    expect(result.isError).toBeFalsy();
    expect(count('/open/team/list')).toBe(2);
  }, 25_000);

  it('仅导入 interactive 模块不应监听 stdin', () => {
    const url = pathToFileURL(resolve('dist/setup/interactive.js')).href;
    const program = `
      const before = process.stdin.listenerCount('data');
      const mod = await import(${JSON.stringify(url)});
      console.log(JSON.stringify({
        before,
        after: process.stdin.listenerCount('data'),
        flowing: process.stdin.readableFlowing
      }));
      mod.closeReadline();
    `;
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
      cwd: home, env: childEnv(false), input: '', encoding: 'utf8', timeout: 3000
    });
    expect(imported.status).toBe(0);
    expect(JSON.parse(imported.stdout)).toEqual({ before: 0, after: 0, flowing: null });
  });

  it('setup 保存新 Token 和 Host 后立即启动能使用新配置', async () => {
    const child = start(cli, ['setup'], false);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    const answer = async (prompt: string, value: string) => {
      await vi.waitFor(() => expect(stdout, stderr).toContain(prompt), { timeout: 3000 });
      child.stdin.write(value + '\n');
    };

    await answer('ApiPost Token:', 'setup-fixture-token');
    await answer('ApiPost Host', host);
    await answer('安全模式', '');
    await answer('默认团队名称', '');
    await answer('默认项目名称', '');
    await answer('URL 前缀', '');
    await answer('选择要配置的编辑器', '');
    await answer('是否启动 MCP Server 测试连接', 'y');
    await vi.waitFor(() => expect(stderr).toContain('工作空间预初始化完成'), { timeout: 3000 });
    expect(requests.find(r => r.path === '/open/team/list')?.token).toBe('setup-fixture-token');
  });

  it('help 和 remove EOF 不需要 Token、不进入删除流程', () => {
    // PATH isolated: even on a regression, do not allow npm uninstall to touch the host.
    const env = { ...childEnv(false), PATH: home };
    const help = spawnSync(process.execPath, [cli, '--help'], { cwd: home, env, input: '', encoding: 'utf8', timeout: 3000 });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('用法');
    const remove = spawnSync(process.execPath, [cli, 'remove'], { cwd: home, env, input: '', encoding: 'utf8', timeout: 3000 });
    expect(remove.status).toBe(0);
    expect(remove.stdout).toContain('已取消');
    expect(remove.stdout).not.toContain('卸载全局 npm 包 apipost-mcp-cli');
  });
});
