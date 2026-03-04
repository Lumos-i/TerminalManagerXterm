# CommandDeck（ConPTY + xterm.js）

CommandDeck（指令甲板）是一个**真正的多面板（分区块）交互式终端**（不是“抓 stdout/stderr 的任务输出窗口”）。

- 后端：`node-pty`（Windows 下优先走 ConPTY；旧系统可能回退 winpty）
- 前端：`xterm.js`（支持 VT/xterm 交互、光标、颜色、全屏应用等）
- 打包：`electron-builder` 输出 Windows `exe`

## 你将得到什么

- 多面板分区终端：每个面板一个会话，**同时在窗口内分区展示**，可运行交互式程序（`ssh`/`python`/`git`/`npm` 等；TUI 在 Windows 下能否完全工作取决于程序本身与 ConPTY 支持）
- 实时显示：
  - 系统 CPU/内存
  - 每个面板对应的**进程树** CPU/内存（父进程 + 子进程聚合）

快捷键：
- `Ctrl+Shift+T` 新建面板
- `Ctrl+W` 关闭当前聚焦面板
- 双击面板标题可重命名

命令完成提醒：
- 当你在某个面板里按回车执行命令后，CommandDeck 会根据进程树/CPU 采样判断“命令已结束”，并在状态栏提示（耗时较长的命令会触发系统通知）
![img_v3_02vf_027c9176-0887-4b6c-a282-85004152848g](https://github.com/user-attachments/assets/aa227f57-dfa3-4db8-8b2f-4f07d1b0ef4a)

## 环境要求（Windows）

- Windows 10/11（建议 Windows 10 1809+ 才有 ConPTY）
- Node.js（建议 18+；若你已安装更高版本也可）
- 如安装 `node-pty` 失败：需要安装 “Visual Studio Build Tools（C++）” 与 Python（node-gyp 依赖）

## 安装依赖

在 **Windows PowerShell / CMD** 里执行（不要在 WSL 里 `npm install`，否则原生模块会编译成 Linux 版本，Windows 跑不起来）：

```powershell
cd TerminalManagerXterm
npm install
```

## 运行（开发模式）

```powershell
npm start
```

## 打包 exe

### 1) 生成便携版 exe（单文件）

```powershell
npm run dist
```

输出位置：`TerminalManagerXterm/dist/` 目录下生成的 `.exe`（文件名会包含 `CommandDeck`）

### 2) 生成安装包（可选）

```powershell
npm run dist:nsis
```

## 常见问题

### Q1：为什么我在 WSL 里装完依赖，回到 Windows 运行就报错？

因为 `node-pty` / `pidusage` 这类包包含原生模块，在 WSL 下会编译成 Linux 二进制；Windows 运行会不匹配。

### Q2：CPU% 可能超过 100% 吗？

可能。不同采样方式/工具对多核 CPU 的 CPU% 定义不同。这里对进程树做了聚合，且允许显示到 `100% * CPU 核心数`，便于观察多进程/多线程负载。
