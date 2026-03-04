const { app, BrowserWindow, ipcMain, Notification } = require("electron");
const path = require("path");
const os = require("os");
const fs = require("fs");

const pty = require("node-pty");
const pidusage = require("pidusage");
const pidtree = require("pidtree");

let mainWindow = null;

const sessions = new Map(); // sessionId -> { pty, title, shell, cwd, pid, createdAt }
let nextSessionId = 1;

let lastCpuSnapshot = null;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function sanitizeTitle(value) {
  const t = String(value ?? "").trim().replace(/\s+/g, " ");
  return t.slice(0, 48) || "终端";
}

function resolvePwsh() {
  const candidates = [
    process.env.PWSH_PATH,
    process.env.TERM_MANAGER_PWSH,
    path.join(process.env.ProgramFiles || "C:\\\\Program Files", "PowerShell", "7", "pwsh.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\\\Program Files (x86)", "PowerShell", "7", "pwsh.exe")
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

function pickDefaultShell() {
  if (process.env.TERM_MANAGER_SHELL) {
    return { shell: process.env.TERM_MANAGER_SHELL, args: [] };
  }

  if (process.platform === "win32") {
    const pwsh = resolvePwsh();
    if (pwsh) return { shell: pwsh, args: ["-NoLogo"] };
    return { shell: "powershell.exe", args: ["-NoLogo"] };
  }

  return { shell: process.env.SHELL || "bash", args: [] };
}

function getDefaultCwd() {
  return process.env.USERPROFILE || process.env.HOME || process.cwd();
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: "#070a10",
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.setAutoHideMenuBar(true);

  mainWindow.loadFile(path.join(__dirname, "index.html"));
}

function broadcast(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(channel, payload);
}

function createSession({ cols, rows, cwd, shell, args, title, env }) {
  const chosen = shell ? { shell, args: Array.isArray(args) ? args : [] } : pickDefaultShell();
  const resolvedCwd = cwd || getDefaultCwd();

  const ptyProcess = pty.spawn(chosen.shell, chosen.args, {
    name: "xterm-256color",
    cols: Number.isFinite(cols) ? cols : 80,
    rows: Number.isFinite(rows) ? rows : 24,
    cwd: resolvedCwd,
    env: {
      ...process.env,
      ...(env || {}),
      TERM: "xterm-256color"
    }
  });

  const sessionId = String(nextSessionId++);
  const session = {
    sessionId,
    pty: ptyProcess,
    pid: ptyProcess.pid,
    title: sanitizeTitle(title || path.basename(chosen.shell)),
    shell: chosen.shell,
    cwd: resolvedCwd,
    createdAt: Date.now(),
    idleFloorPidsCount: null,
    lastSample: {
      ts: 0,
      pidsCount: 0,
      cpuPercent: 0
    },
    watch: {
      active: false,
      startedAt: 0,
      baselinePidsCount: null,
      runningSeen: false,
      finishStableCount: 0
    }
  };

  sessions.set(sessionId, session);

  ptyProcess.onData((data) => broadcast("pty:data", { sessionId, data }));
  ptyProcess.onExit(({ exitCode, signal }) => {
    broadcast("pty:exit", { sessionId, exitCode, signal });
    sessions.delete(sessionId);
  });

  return {
    sessionId,
    pid: ptyProcess.pid,
    title: session.title,
    shell: session.shell,
    cwd: session.cwd
  };
}

function closeSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;
  try {
    session.pty.kill();
  } catch {
    // ignore
  }
  sessions.delete(sessionId);
}

function maybeStartWatch(session, data) {
  if (!session || !data) return;
  // Enter 通常是 \r；有些情况下会是 \n 或 \r\n
  const hasEnter = String(data).includes("\r") || String(data).includes("\n");
  if (!hasEnter) return;

  // 如果已经在监控中，不叠加
  if (session.watch?.active) return;

  // 只在“看起来处于空闲/提示符”状态时启动监控，避免在 ssh/vim 等交互程序里误触发
  const idleFloor = Number.isFinite(session.idleFloorPidsCount) ? session.idleFloorPidsCount : null;
  if (idleFloor != null) {
    const sample = session.lastSample || { pidsCount: 0, cpuPercent: 0 };
    const likelyBusy = (sample.cpuPercent || 0) >= 2.0 || (sample.pidsCount || 0) > idleFloor;
    if (likelyBusy) return;
  }

  session.watch = {
    active: true,
    startedAt: Date.now(),
    baselinePidsCount: Number.isFinite(session.lastSample?.pidsCount) ? session.lastSample.pidsCount : null,
    runningSeen: false,
    finishStableCount: 0
  };
}

function notifyCommandFinished(session) {
  if (!session) return;

  const now = Date.now();
  const durationMs = session.watch?.startedAt ? now - session.watch.startedAt : 0;
  const title = session.title || "终端";

  // 先发应用内消息
  broadcast("pty:commandFinished", {
    sessionId: session.sessionId,
    title,
    ts: now,
    durationMs
  });

  // OS 通知：仅对“明显耗时”的命令提示，避免频繁弹窗
  if (durationMs >= 3000 && Notification.isSupported()) {
    try {
      new Notification({
        title: "CommandDeck",
        body: `「${title}」命令已执行完成`
      }).show();
    } catch {
      // ignore
    }
  }
}

function snapshotCpuPercent() {
  const cpus = os.cpus();
  if (!lastCpuSnapshot || lastCpuSnapshot.length !== cpus.length) {
    lastCpuSnapshot = cpus;
    return 0;
  }

  let idleDelta = 0;
  let totalDelta = 0;
  for (let i = 0; i < cpus.length; i++) {
    const prev = lastCpuSnapshot[i].times;
    const cur = cpus[i].times;
    const prevTotal = prev.user + prev.nice + prev.sys + prev.idle + prev.irq;
    const curTotal = cur.user + cur.nice + cur.sys + cur.idle + cur.irq;
    totalDelta += curTotal - prevTotal;
    idleDelta += cur.idle - prev.idle;
  }

  lastCpuSnapshot = cpus;
  if (totalDelta <= 0) return 0;
  return clamp((1 - idleDelta / totalDelta) * 100, 0, 100);
}

async function getPidsForTree(rootPid) {
  const numericRoot = Number(rootPid);
  if (!Number.isFinite(numericRoot) || numericRoot <= 0) return [];
  try {
    const pids = await pidtree(numericRoot, { root: true });
    return (Array.isArray(pids) ? pids : [numericRoot])
      .map((p) => Number(p))
      .filter((p) => Number.isFinite(p) && p > 0);
  } catch {
    return [numericRoot];
  }
}

async function aggregatePidStats(pids) {
  const cpuCount = os.cpus().length || 1;
  const cpuCap = 100 * cpuCount;

  if (!pids.length) {
    return { cpuPercent: 0, memoryMB: 0, pidsCount: 0 };
  }

  try {
    const stats = await pidusage(pids);
    let cpu = 0;
    let memory = 0;

    for (const pid of pids) {
      const s = stats[pid];
      if (!s) continue;
      if (typeof s.cpu === "number") cpu += s.cpu;
      if (typeof s.memory === "number") memory += s.memory;
    }

    return {
      cpuPercent: clamp(cpu, 0, cpuCap),
      memoryMB: memory / 1024 / 1024,
      pidsCount: pids.length
    };
  } catch {
    return { cpuPercent: 0, memoryMB: 0, pidsCount: pids.length, error: true };
  }
}

let statsLoopRunning = false;
async function statsLoop() {
  if (statsLoopRunning) return;
  statsLoopRunning = true;

  try {
    // System stats
    const sysCpuPercent = snapshotCpuPercent();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const sysMemPercent = totalMem > 0 ? (usedMem / totalMem) * 100 : 0;

    // Session stats (parallel)
    const sessionEntries = Array.from(sessions.values());
    const sessionStatsEntries = await Promise.all(
      sessionEntries.map(async (s) => {
        const pids = await getPidsForTree(s.pid);
        const agg = await aggregatePidStats(pids);

        s.lastSample = {
          ts: Date.now(),
          pidsCount: Array.isArray(pids) ? pids.length : 0,
          cpuPercent: typeof agg.cpuPercent === "number" ? agg.cpuPercent : 0
        };

        if (Number.isFinite(s.lastSample.pidsCount)) {
          if (s.idleFloorPidsCount == null || s.lastSample.pidsCount < s.idleFloorPidsCount) {
            s.idleFloorPidsCount = s.lastSample.pidsCount;
          }
        }

        // 命令结束检测：用户按 Enter 后开始监控，看到“运行迹象”后再判断稳定回落即完成
        if (s.watch?.active) {
          if (s.watch.baselinePidsCount == null) s.watch.baselinePidsCount = s.lastSample.pidsCount;

          const baseline = s.watch.baselinePidsCount ?? 0;
          const cpuBusy = s.lastSample.cpuPercent >= 2.0;
          const procBusy = s.lastSample.pidsCount > baseline;
          const runningNow = cpuBusy || procBusy;

          if (runningNow) {
            s.watch.runningSeen = true;
            s.watch.finishStableCount = 0;
          } else if (s.watch.runningSeen) {
            // 连续两次采样都处于“空闲”才算结束，避免瞬时抖动误报
            s.watch.finishStableCount += 1;
            if (s.watch.finishStableCount >= 2) {
              s.watch.active = false;
              notifyCommandFinished(s);
            }
          }
        }

        return [
          s.sessionId,
          {
            pid: s.pid,
            title: s.title,
            shell: s.shell,
            cwd: s.cwd,
            ...agg
          }
        ];
      })
    );

    const sessionStats = Object.fromEntries(sessionStatsEntries);

    broadcast("stats:update", {
      ts: Date.now(),
      system: {
        cpuPercent: sysCpuPercent,
        memPercent: clamp(sysMemPercent, 0, 100),
        memUsedMB: usedMem / 1024 / 1024,
        memTotalMB: totalMem / 1024 / 1024
      },
      sessions: sessionStats
    });
  } finally {
    statsLoopRunning = false;
    setTimeout(statsLoop, 1000);
  }
}

app.whenReady().then(() => {
  createMainWindow();
  statsLoop();

  ipcMain.handle("pty:create", (_event, opts) => createSession(opts || {}));
  ipcMain.on("pty:write", (_event, { sessionId, data }) => {
    const session = sessions.get(String(sessionId));
    if (!session) return;
    maybeStartWatch(session, data);
    try {
      session.pty.write(String(data || ""));
    } catch {
      // ignore
    }
  });
  ipcMain.on("pty:resize", (_event, { sessionId, cols, rows }) => {
    const session = sessions.get(String(sessionId));
    if (!session) return;
    const c = Number(cols);
    const r = Number(rows);
    if (!Number.isFinite(c) || !Number.isFinite(r)) return;
    try {
      session.pty.resize(c, r);
    } catch {
      // ignore
    }
  });
  ipcMain.handle("pty:close", (_event, { sessionId }) => {
    closeSession(String(sessionId));
    return { ok: true };
  });

  ipcMain.handle("pty:rename", (_event, { sessionId, title }) => {
    const session = sessions.get(String(sessionId));
    if (!session) return { ok: false, error: "not_found" };
    session.title = sanitizeTitle(title);
    return { ok: true, title: session.title };
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on("before-quit", () => {
  for (const s of sessions.values()) {
    try {
      s.pty.kill();
    } catch {
      // ignore
    }
  }
  sessions.clear();
});

app.on("window-all-closed", () => {
  // Windows/Linux：窗口全关退出
  if (process.platform !== "darwin") app.quit();
});
