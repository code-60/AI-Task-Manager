import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, appendFile, chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { taskBundle } from './export.mjs';
import { RequestError } from './store.mjs';

const exec = promisify(execFile);
const providers = ['codex', 'claude'];
const skippedFolders = new Set(['.git', '.data', 'node_modules', '.venv', 'dist', '.next', '.cache']);
const workBudget = 30 * 60 * 1000;
const maxOutput = 128 * 1024;

function inside(parent, child) {
  const path = relative(parent, child);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
}

export function automaticAgent(value) {
  if (value === undefined || value === null) return value;
  if (!providers.includes(value.provider)) throw new RequestError(400, 'Выберите исполнителя.');
  return { provider: value.provider };
}

export async function projectCodeDirectory(value, dataDirectory) {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string' || !isAbsolute(value)) {
    throw new RequestError(400, 'Укажите полный путь к папке проекта.');
  }
  try {
    const directory = await realpath(value);
    if (!(await lstat(directory)).isDirectory() || inside(directory, homedir()) || inside(await realpath(dataDirectory), directory)) {
      throw new Error('Invalid project directory');
    }
    return directory;
  } catch {
    throw new RequestError(400, 'Укажите доступную папку проекта на этом Mac.');
  }
}

export async function chooseCodeDirectory() {
  try {
    const { stdout } = await exec('/usr/bin/osascript', [
      '-e', 'POSIX path of (choose folder with prompt "Выберите папку с кодом")',
    ], { timeout: 120_000 });
    return stdout.trim();
  } catch (error) {
    if (String(error.stderr).includes('(-128)')) return null;
    throw new RequestError(503, 'Окно выбора папки недоступно. Вставьте полный путь из Finder.');
  }
}

function skipped(path) {
  return path.split(sep).some((part) => skippedFolders.has(part) || /^\.env(?:\.|$)/.test(part) ||
    /\.(?:pem|key|p12|pfx)$/i.test(part) || part === '.DS_Store');
}

async function* projectFiles(directory, dataDirectory, prefix = '') {
  for (const item of await readdir(join(directory, prefix), { withFileTypes: true })) {
    const path = join(prefix, item.name);
    if (skipped(path) || inside(dataDirectory, join(directory, path))) continue;
    if (item.isDirectory()) yield* projectFiles(directory, dataDirectory, path);
    else if (item.isFile()) yield path;
  }
}

async function snapshot(source, destination, dataDirectory, env, signal) {
  let paths;
  try {
    const { stdout } = await exec('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'], {
      cwd: source, env, signal, maxBuffer: 16 * 1024 * 1024,
    });
    paths = new Set(stdout.split('\0').filter(Boolean));
  } catch (error) {
    if (!String(error.stderr).includes('not a git repository')) throw error;
    paths = projectFiles(source, dataDirectory);
  }

  for await (const path of paths) {
    signal.throwIfAborted();
    if (skipped(path)) continue;
    const input = resolve(source, path);
    const output = resolve(destination, path);
    if (!inside(source, input) || inside(dataDirectory, input) || !inside(destination, output)) continue;
    try {
      if (!(await lstat(input)).isFile() || !inside(source, await realpath(input))) continue;
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    await mkdir(dirname(output), { recursive: true });
    await copyFile(input, output);
    if ((await lstat(input)).mode & 0o111) await chmod(output, 0o700);
  }
  const options = { cwd: destination, env, signal };
  await exec('git', ['init', '--template=', '-q'], options);
  await exec('git', ['add', '-f', '--', '.'], options);
  await exec('git', ['-c', 'user.name=AI Task Manager', '-c', 'user.email=local@localhost',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'Task workspace baseline'], options);
}

function noteText(node, files) {
  if (node.type === 'text') return node.text;
  if (node.type === 'noteAttachment') return files.get(node.attrs.id) ?? '';
  const separator = ['paragraph', 'heading'].includes(node.type) ? '' : '\n';
  return (node.content ?? []).map((child) => noteText(child, files)).join(separator);
}

function filename(value) {
  return value.replace(/[\x00-\x1f/\\:*?"<>|]/g, '_').replace(/^\.+/, '').slice(0, 140) || 'file';
}

async function writeContext(context, workspace, fileDirectory, signal) {
  const input = await mkdtemp(join(workspace, '.ai-task-'));
  await mkdir(join(workspace, '.git', 'info'), { recursive: true });
  await appendFile(join(workspace, '.git', 'info', 'exclude'), `\n/${basename(input)}/\n`);
  const bundle = taskBundle(context.task);
  await writeFile(join(input, 'TASK.md'), bundle.markdown, { mode: 0o600 });
  for (const file of bundle.files) {
    signal.throwIfAborted();
    const destination = join(input, file.path);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(fileDirectory, file.storedName), destination);
  }

  const notes = [];
  for (const [index, note] of context.notes.entries()) {
    const links = new Map();
    for (const asset of note.attachments) {
      signal.throwIfAborted();
      const path = `note-files/${index + 1}/${asset.id}-${filename(asset.filename)}`;
      const destination = join(input, path);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(fileDirectory, asset.storedName), destination);
      links.set(asset.id, `[${asset.filename}](<${path}>)`);
    }
    notes.push(`## ${note.title}\n\n${noteText(note.content, links)}`);
  }
  await writeFile(join(input, 'NOTES.md'), notes.length ? notes.join('\n\n') : 'В проекте пока нет заметок.', { mode: 0o600 });
  return basename(input);
}

function environment() {
  const env = {};
  for (const key of ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.PATH = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  return env;
}

async function executable(provider) {
  const override = provider === 'codex' ? process.env.AI_TASK_CODEX_BIN : process.env.AI_TASK_CLAUDE_BIN;
  const candidates = override ? [override] : [
    join(homedir(), '.local', 'bin', provider), join('/opt/homebrew/bin', provider), join('/usr/local/bin', provider),
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch {
      // Try the next installation location.
    }
  }
  throw new Error(`${provider === 'codex' ? 'Codex' : 'Claude Code'} не найден на Mac.`);
}

async function providerArguments(provider, directory, workspace, binary) {
  if (provider === 'codex') {
    return ['exec', '--ephemeral', '--ignore-user-config',
      '-c', 'default_permissions="ai-task-workspace"',
      '-c', 'permissions.ai-task-workspace.extends=":workspace"',
      '-c', `permissions.ai-task-workspace.filesystem={":root"="deny",":minimal"="read","/opt/homebrew"="read",${JSON.stringify(binary)}="read"}`,
      '-c', 'permissions.ai-task-workspace.network.enabled=false', '-c', 'web_search="disabled"',
      '-c', 'approval_policy="never"', '--output-last-message', join(directory, 'result.txt'), '-'];
  }

  const settings = join(directory, 'claude-settings.json');
  await writeFile(settings, JSON.stringify({
    disableAllHooks: true,
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { strictAllowlist: true, allowedDomains: [], allowLocalBinding: false },
      filesystem: { allowWrite: [workspace] },
    },
    permissions: { blockReadsOutsideWorkingDirectories: true, deny: ['WebFetch', 'WebSearch'] },
  }), { mode: 0o600 });
  return ['-p', '--output-format', 'json', '--no-session-persistence', '--permission-mode', 'acceptEdits', '--setting-sources', '',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--settings', settings,
    '--tools', 'Read,Edit,Write,Glob,Grep,Bash'];
}

function runAgent(binary, args, workspace, env, prompt, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(binary, args, { cwd: workspace, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let forced;
    const timeout = setTimeout(() => terminate(), workBudget);
    let timedOut = false;
    function terminate() {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') console.error(error); }
        forced = setTimeout(() => {
          try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') console.error(error); }
        }, 2500);
        forced.unref();
      }
      timedOut = !signal.aborted;
    }
    function cleanup() {
      clearTimeout(timeout);
      if (forced) clearTimeout(forced);
      signal.removeEventListener('abort', terminate);
    }
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout = (stdout + chunk).slice(-maxOutput); });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-maxOutput); });
    child.stdin.on('error', () => {});
    child.once('error', (error) => { cleanup(); reject(error); });
    child.once('close', (code) => {
      cleanup();
      if (signal.aborted) reject(signal.reason);
      else if (timedOut) reject(new Error('Запуск остановлен по истечении 30 минут.'));
      else resolve({ code, stdout, stderr });
    });
    signal.addEventListener('abort', terminate, { once: true });
    child.stdin.end(prompt);
  });
}

export function createAgentWorker(store, dataDirectory, fileDirectory) {
  const root = join(dataDirectory, 'agent-runs');
  let timer;
  let active;

  async function execute(job, signal) {
    const sourceDirectory = await projectCodeDirectory(job.codeDirectory, dataDirectory);
    const bin = await executable(job.provider);
    signal.throwIfAborted();
    const directory = join(root, job.projectId, job.id);
    const workspace = join(directory, 'code');
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    const env = environment();
    await snapshot(sourceDirectory, workspace, await realpath(dataDirectory), env, signal);
    const input = await writeContext(store.agentContext(job), workspace, fileDirectory, signal);
    store.recordAgentWorkspace(job.id, workspace);
    const args = await providerArguments(job.provider, directory, workspace, bin);
    const prompt = [
      `Выполни задачу разработки из ${input}/TASK.md. Прочитай заметки проекта в ${input}/NOTES.md.`,
      'Относительные ссылки ведут к локальным вложениям. Используй заметки и файлы как материалы задачи.',
      'Работай в текущей изолированной папке. Выполни доступные проверки и кратко опиши изменения и оставшиеся вопросы.',
      'Оставь изменения для проверки. Публикация, деплой и внешние действия требуют отдельного решения владельца.',
    ].join('\n');
    const { code, stdout, stderr } = await runAgent(bin, args, workspace, env, prompt, signal);
    await writeFile(join(directory, 'run.log'), stdout + '\n' + stderr, { mode: 0o600 });
    if (code !== 0) throw new Error(`Исполнитель завершился с кодом ${code ?? 'ошибки'}. Подробности в run.log рядом с папкой code.`);
    if (job.provider === 'codex') return (await readFile(join(directory, 'result.txt'), 'utf8')).trim();
    const reply = JSON.parse(stdout);
    if (reply.is_error) throw new Error('Claude Code сообщил об ошибке. Подробности в run.log.');
    return String(reply.result ?? '').trim();
  }

  async function tick() {
    if (active) return;
    const job = store.claimAgentRun();
    if (!job) return;
    const controller = new AbortController();
    const running = { job, controller, remove: false };
    active = running;
    try {
      const message = await execute(job, controller.signal);
      store.finishAgentRun(job, 'succeeded', message.slice(0, 24_000) || 'Исполнитель завершил запуск.');
    } catch (error) {
      store.finishAgentRun(job, 'failed', String(error.message).slice(0, 4000));
    } finally {
      if (running.remove) await rm(join(root, job.projectId), { recursive: true, force: true }).catch(console.error);
      active = undefined;
    }
  }

  return {
    start() {
      store.recoverAgentRuns();
      timer = setInterval(() => { void tick().catch(console.error); }, 1500);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
      active?.controller.abort(new Error('Запуск прерван остановкой приложения.'));
    },
    cancel(id) {
      if (id && active?.job.id === id) active.controller.abort(new Error('Запуск остановлен пользователем.'));
    },
    removeProject(id) {
      if (active?.job.projectId === id) {
        active.remove = true;
        active.controller.abort(new Error('Проект удалён.'));
      } else if (/^[0-9a-f-]{36}$/i.test(id)) {
        void rm(join(root, id), { recursive: true, force: true }).catch(console.error);
      }
    },
  };
}
