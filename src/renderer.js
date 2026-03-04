const { ipcRenderer } = require("electron");
const { Terminal } = require("xterm");
const { FitAddon } = require("xterm-addon-fit");

const elPaneGrid = document.getElementById("pane-grid");
const elSysCpu = document.getElementById("sys-cpu");
const elSysMem = document.getElementById("sys-mem");
const elStatusLeft = document.getElementById("status-left");
const elStatusRight = document.getElementById("status-right");

const btnNew = document.getElementById("btn-new");
const btnClose = document.getElementById("btn-close");

/** @type {Map<string, any>} */
const panes = new Map(); // sessionId -> pane object
let activeSessionId = null;

function fmtPercent(value, digits = 1) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "--";
  return `${value.toFixed(digits)}%`;
}

function fmtMB(value, digits = 0) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "--";
  return `${value.toFixed(digits)} MB`;
}

function setStatus(textLeft, textRight = "") {
  elStatusLeft.textContent = textLeft || "";
  elStatusRight.textContent = textRight || "";
}

function sanitizeTitle(value) {
  const t = String(value ?? "").trim().replace(/\s+/g, " ");
  return t.slice(0, 48);
}

async function renamePane(pane) {
  if (!pane || pane._renaming) return;
  pane._renaming = true;

  const input = document.createElement("input");
  input.className = "pane-title-input";
  input.value = pane.title || "";
  input.spellcheck = false;

  // 将输入框插入标题位置
  pane.titleEl.style.display = "none";
  pane.titleEl.parentElement.insertBefore(input, pane.metaEl);
  input.focus();
  input.select();

  let canceled = false;
  const cleanup = () => {
    try {
      input.remove();
    } catch {
      // ignore
    }
    pane.titleEl.style.display = "";
    pane._renaming = false;
  };

  const commit = async () => {
    const nextTitle = sanitizeTitle(input.value);
    if (!nextTitle) {
      cleanup();
      return;
    }

    // 先更新 UI，再同步到主进程
    pane.title = nextTitle;
    pane.titleEl.textContent = nextTitle;
    setStatus(`已重命名：${nextTitle}`, "");

    try {
      const res = await ipcRenderer.invoke("pty:rename", { sessionId: pane.sessionId, title: nextTitle });
      if (res?.ok && res?.title) {
        pane.title = res.title;
        pane.titleEl.textContent = res.title;
      }
    } catch {
      // ignore
    } finally {
      cleanup();
    }
  };

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      canceled = true;
      cleanup();
    }
  });

  input.addEventListener("blur", () => {
    if (canceled) return;
    commit();
  });
}

function setActivePane(sessionId) {
  const id = String(sessionId);
  if (!panes.has(id)) return;
  activeSessionId = id;

  for (const pane of panes.values()) {
    pane.paneEl.classList.toggle("active", pane.sessionId === activeSessionId);
  }

  const pane = panes.get(activeSessionId);
  if (pane) {
    pane.fitAddon.fit();
    const dims = pane.fitAddon.proposeDimensions();
    if (dims && dims.cols && dims.rows) {
      ipcRenderer.send("pty:resize", { sessionId: pane.sessionId, cols: dims.cols, rows: dims.rows });
    }
    pane.terminal.focus();
    setStatus(
      `终端：${pane.title}`,
      `CPU ${fmtPercent(pane.stats?.cpuPercent)}  ·  MEM ${fmtMB(pane.stats?.memoryMB)}`
    );
  }
}

function renderPaneHeader(pane) {
  const stats = pane.stats;
  if (stats) {
    const pieces = [];
    pieces.push(`CPU ${fmtPercent(stats.cpuPercent)}`);
    pieces.push(`MEM ${fmtMB(stats.memoryMB)}`);
    pane.metaEl.textContent = pieces.join("  ·  ");
    return;
  }
  pane.metaEl.textContent = pane.alive ? "等待统计…" : "已退出";
}

async function createPane() {
  const paneTitle = `终端 ${panes.size + 1}`;

  const paneEl = document.createElement("div");
  paneEl.className = "pane";

  const headerEl = document.createElement("div");
  headerEl.className = "pane-header";

  const titleEl = document.createElement("div");
  titleEl.className = "pane-title";
  titleEl.textContent = paneTitle;

  const metaEl = document.createElement("div");
  metaEl.className = "pane-meta";
  metaEl.textContent = "启动中…";

  const closeEl = document.createElement("button");
  closeEl.className = "pane-close";
  closeEl.textContent = "×";
  closeEl.title = "关闭";

  headerEl.appendChild(titleEl);
  headerEl.appendChild(metaEl);
  headerEl.appendChild(closeEl);

  const terminalHostEl = document.createElement("div");
  terminalHostEl.className = "pane-terminal";

  paneEl.appendChild(headerEl);
  paneEl.appendChild(terminalHostEl);
  elPaneGrid.appendChild(paneEl);

  const fitAddon = new FitAddon();
  const terminal = new Terminal({
    cursorBlink: true,
    fontFamily: "Consolas, ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: 13,
    theme: {
      background: "#070a10",
      foreground: "rgba(242, 247, 255, 0.90)",
      cursor: "#6aa9ff",
      selectionBackground: "rgba(106, 169, 255, 0.35)",
      black: "#0b0f17",
      brightBlack: "#2b3342",
      red: "#ff5b5b",
      brightRed: "#ff7b7b",
      green: "#3ddc97",
      brightGreen: "#67f0b0",
      yellow: "#ffd166",
      brightYellow: "#ffe29a",
      blue: "#6aa9ff",
      brightBlue: "#8ac2ff",
      magenta: "#b58bff",
      brightMagenta: "#d1b4ff",
      cyan: "#54e1ff",
      brightCyan: "#82ebff",
      white: "rgba(229, 238, 255, 0.82)",
      brightWhite: "rgba(242, 247, 255, 0.95)"
    },
    scrollback: 5000
  });
  terminal.loadAddon(fitAddon);
  terminal.open(terminalHostEl);
  fitAddon.fit();

  const dims = fitAddon.proposeDimensions();
  const cols = dims?.cols || 80;
  const rows = dims?.rows || 24;

  const created = await ipcRenderer.invoke("pty:create", { cols, rows, title: paneTitle });

  const pane = {
    sessionId: String(created.sessionId),
    pid: created.pid,
    title: created.title || paneTitle,
    shell: created.shell,
    cwd: created.cwd,
    terminal,
    fitAddon,
    paneEl,
    titleEl,
    metaEl,
    stats: null,
    alive: true
  };

  panes.set(pane.sessionId, pane);

  terminal.onData((data) => {
    ipcRenderer.send("pty:write", { sessionId: pane.sessionId, data });
  });

  // 不输出调试信息到终端，保持体验“像真终端”

  renderPaneHeader(pane);

  paneEl.addEventListener("mousedown", () => setActivePane(pane.sessionId));
  terminalHostEl.addEventListener("mousedown", () => setActivePane(pane.sessionId));
  titleEl.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    renamePane(pane);
  });
  closeEl.addEventListener("click", (e) => {
    e.stopPropagation();
    closePane(pane.sessionId);
  });

  if (panes.size === 1) setActivePane(pane.sessionId);
  else setActivePane(pane.sessionId);

  return pane.sessionId;
}

async function closePane(sessionId) {
  const id = String(sessionId);
  const pane = panes.get(id);
  if (!pane) return;

  try {
    await ipcRenderer.invoke("pty:close", { sessionId: id });
  } catch {
    // ignore
  }

  pane.alive = false;
  try {
    pane.terminal.dispose();
  } catch {
    // ignore
  }

  try {
    pane.paneEl.remove();
  } catch {
    // ignore
  }

  panes.delete(id);

  if (activeSessionId === id) {
    const next = panes.values().next().value;
    activeSessionId = next ? next.sessionId : null;
  }

  if (activeSessionId) setActivePane(activeSessionId);
  else {
    setStatus("无活动终端", "");
  }
}

ipcRenderer.on("pty:data", (_event, { sessionId, data }) => {
  const pane = panes.get(String(sessionId));
  if (!pane) return;
  pane.terminal.write(data);
});

ipcRenderer.on("pty:exit", (_event, { sessionId, exitCode }) => {
  const pane = panes.get(String(sessionId));
  if (!pane) return;
  pane.alive = false;
  pane.terminal.writeln(`\r\n\x1b[33m[Process exited] code=${exitCode}\x1b[0m`);
  pane.metaEl.textContent = `已退出（code=${exitCode}）`;
  if (activeSessionId === String(sessionId)) {
    setStatus(`进程已退出（code=${exitCode}）`, "");
  }
});

ipcRenderer.on("pty:commandFinished", (_event, payload) => {
  const sessionId = String(payload?.sessionId ?? "");
  const pane = panes.get(sessionId);
  const title = payload?.title || pane?.title || "终端";
  const durationMs = Number(payload?.durationMs || 0);
  const durationSec = durationMs > 0 ? Math.round(durationMs / 1000) : null;

  if (pane) {
    pane.paneEl.classList.add("finished");
    setTimeout(() => pane.paneEl.classList.remove("finished"), 1600);
  }

  setStatus(`完成：${title}`, durationSec != null ? `耗时 ${durationSec}s` : "");
});

ipcRenderer.on("stats:update", (_event, payload) => {
  const sys = payload?.system;
  if (sys) {
    elSysCpu.textContent = fmtPercent(sys.cpuPercent, 1);
    elSysMem.textContent = `${fmtPercent(sys.memPercent, 1)} (${fmtMB(sys.memUsedMB, 0)}/${fmtMB(sys.memTotalMB, 0)})`;
  }

  const sessionStats = payload?.sessions || {};
  for (const [sessionId, stats] of Object.entries(sessionStats)) {
    const pane = panes.get(String(sessionId));
    if (!pane) continue;
    pane.stats = stats;
    renderPaneHeader(pane);
  }

  if (activeSessionId && panes.has(activeSessionId)) {
    const pane = panes.get(activeSessionId);
    setStatus(
      `终端：${pane.title}`,
      `CPU ${fmtPercent(pane.stats?.cpuPercent)}  ·  MEM ${fmtMB(pane.stats?.memoryMB)}`
    );
  }
});

btnNew.addEventListener("click", () => createPane());
btnClose.addEventListener("click", () => {
  if (!activeSessionId) return;
  closePane(activeSessionId);
});

window.addEventListener("resize", () => {
  for (const pane of panes.values()) {
    pane.fitAddon.fit();
    const dims = pane.fitAddon.proposeDimensions();
    if (dims && dims.cols && dims.rows) {
      ipcRenderer.send("pty:resize", { sessionId: pane.sessionId, cols: dims.cols, rows: dims.rows });
    }
  }
});

window.addEventListener("keydown", (e) => {
  // Ctrl+Shift+T 新建面板
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "t") {
    e.preventDefault();
    createPane();
    return;
  }
  // Ctrl+W 关闭当前面板
  if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "w") {
    e.preventDefault();
    if (activeSessionId) closePane(activeSessionId);
  }
});

// 默认创建一个面板
createPane().catch((err) => {
  setStatus("启动失败", String(err?.message || err));
});
