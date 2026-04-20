import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import { watch as fsWatch, FSWatcher } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileP = promisify(execFile);

type SessionFile = {
  pid: number;
  sessionId: string;
  cwd: string;
  name?: string;
};

const SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');
const SAFETY_POLL_MS = 30_000;
const WATCH_RETRY_MS = 5_000;
const DEBOUNCE_MS = 100;

const lastApplied = new WeakMap<vscode.Terminal, string>();

let output: vscode.OutputChannel;
let watcher: FSWatcher | undefined;
let watchRetryTimer: NodeJS.Timeout | undefined;
let safetyTimer: NodeJS.Timeout | undefined;
let debounceTimer: NodeJS.Timeout | undefined;

export function activate(context: vscode.ExtensionContext) {
  output = vscode.window.createOutputChannel('Claude Terminal Name Sync');
  context.subscriptions.push(output);

  context.subscriptions.push(
    vscode.commands.registerCommand('claudeTerminalNameSync.syncNow', () => {
      void syncAll('manual');
    }),
    vscode.window.onDidOpenTerminal(() => void syncAll('terminal-open')),
    vscode.window.onDidCloseTerminal(t => lastApplied.delete(t)),
    { dispose: teardown },
  );

  setupWatcher();
  safetyTimer = setInterval(() => void syncAll('safety-poll'), SAFETY_POLL_MS);
  void syncAll('activate');
}

export function deactivate() {
  teardown();
}

function teardown() {
  watcher?.close();
  watcher = undefined;
  if (watchRetryTimer) clearTimeout(watchRetryTimer);
  if (safetyTimer) clearInterval(safetyTimer);
  if (debounceTimer) clearTimeout(debounceTimer);
}

function setupWatcher() {
  try {
    watcher = fsWatch(SESSIONS_DIR, { persistent: false }, (_evt, filename) => {
      if (filename && !/^\d+\.json$/.test(String(filename))) return;
      scheduleSync('fs-event');
    });
    watcher.on('error', err => {
      output.appendLine(`[watch] error: ${String(err)} — will retry`);
      watcher?.close();
      watcher = undefined;
      scheduleWatchRetry();
    });
    output.appendLine(`[watch] watching ${SESSIONS_DIR}`);
  } catch (err) {
    output.appendLine(
      `[watch] setup failed (${String(err)}) — will retry in ${WATCH_RETRY_MS}ms`,
    );
    scheduleWatchRetry();
  }
}

function scheduleWatchRetry() {
  if (watchRetryTimer) return;
  watchRetryTimer = setTimeout(() => {
    watchRetryTimer = undefined;
    if (!watcher) setupWatcher();
  }, WATCH_RETRY_MS);
}

// Coalesce rapid-fire events (atomic rewrites often fire twice).
function scheduleSync(trigger: string) {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined;
    void syncAll(trigger);
  }, DEBOUNCE_MS);
}

async function syncAll(trigger: string) {
  const sessions = await loadSessions();
  if (sessions.length === 0) return;

  for (const term of vscode.window.terminals) {
    try {
      await syncOne(term, sessions, trigger);
    } catch (err) {
      output.appendLine(`[sync] error on terminal "${term.name}": ${String(err)}`);
    }
  }
}

async function syncOne(
  term: vscode.Terminal,
  sessions: SessionFile[],
  trigger: string,
) {
  const shellPid = await term.processId;
  if (!shellPid) return;

  const claudePid = await findClaudeChild(shellPid);
  if (!claudePid) return;

  const session = sessions.find(s => s.pid === claudePid);
  if (!session) return;

  const fallbackToCwd = vscode.workspace
    .getConfiguration('claudeTerminalNameSync')
    .get<boolean>('fallbackToCwd', false);

  const target =
    session.name ??
    (fallbackToCwd ? path.basename(session.cwd) : undefined);
  if (!target) return;

  if (lastApplied.get(term) === target) return;

  const previouslyActive = vscode.window.activeTerminal;
  term.show(true);
  await vscode.commands.executeCommand(
    'workbench.action.terminal.renameWithArg',
    { name: target },
  );
  if (previouslyActive && previouslyActive !== term) {
    previouslyActive.show(true);
  }

  lastApplied.set(term, target);
  output.appendLine(
    `[${trigger}] renamed terminal pid=${shellPid} → claude pid=${claudePid} → "${target}"`,
  );
}

async function loadSessions(): Promise<SessionFile[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(SESSIONS_DIR);
  } catch {
    return [];
  }

  const out: SessionFile[] = [];
  await Promise.all(
    entries
      .filter(f => /^\d+\.json$/.test(f))
      .map(async f => {
        try {
          const raw = await fs.readFile(path.join(SESSIONS_DIR, f), 'utf8');
          const parsed = JSON.parse(raw) as SessionFile;
          if (parsed && typeof parsed.pid === 'number') out.push(parsed);
        } catch {
          // ignore partial / missing files
        }
      }),
  );
  return out;
}

// Find a `claude` process whose ancestor chain includes `shellPid`.
// Claude may be a direct child of the shell, or nested under a wrapper
// (e.g. `sh -c claude`), so we walk upward from every claude process.
async function findClaudeChild(shellPid: number): Promise<number | undefined> {
  let stdout: string;
  try {
    ({ stdout } = await execFileP('ps', ['-Ao', 'pid=,ppid=,comm=']));
  } catch {
    return undefined;
  }

  type Row = { pid: number; ppid: number; comm: string };
  const rows: Row[] = [];
  for (const line of stdout.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    rows.push({ pid: +m[1], ppid: +m[2], comm: m[3].trim() });
  }

  const byPid = new Map(rows.map(r => [r.pid, r]));
  const isClaude = (comm: string) =>
    /(^|\/)claude$/.test(comm) || comm.endsWith(' claude');

  for (const r of rows) {
    if (!isClaude(r.comm)) continue;
    let cur: Row | undefined = r;
    let hops = 0;
    while (cur && hops++ < 20) {
      if (cur.ppid === shellPid) return r.pid;
      cur = byPid.get(cur.ppid);
    }
  }
  return undefined;
}
