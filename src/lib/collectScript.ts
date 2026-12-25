/**
 * 本机日志一键汇总脚本生成器：
 * Chrome/Edge 的 showDirectoryPicker() 会硬拦截 AppData、用户主目录等所谓“系统目录”
 * （弹窗报错：“无法打开此文件夹，因为其中含有系统文件”），网页无法绕过该浏览器限制。
 *
 * 通过让用户在本机运行一份纯本地、可审计、零联网的轻量脚本，把各 AI 工具的用量日志
 * 增量复制到「桌面/TokenScope-Logs」（普通文件夹，浏览器绝不拦截），
 * 之后在网页端只需绑定这一个目录，即可真正一键抓取全部工具，并顺带长期备份豆包工作日志。
 */

export const COLLECT_DIR_NAME = 'TokenScope-Logs'

/** 生成 Windows 一键汇总脚本（.bat，双击即运行，使用系统内置 robocopy，增量复制） */
export function buildWindowsCollectBat(): string {
  const lines = [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal EnableExtensions',
    '',
    'title TokenScope 一键汇总本地用量日志',
    `set "DST=%USERPROFILE%\\Desktop\\${COLLECT_DIR_NAME}"`,
    'if not exist "%DST%" mkdir "%DST%" >nul 2>&1',
    '',
    'echo ======================================================',
    'echo   TokenScope 本地用量日志一键汇总（纯本地，不联网）',
    'echo   输出目录: %DST%',
    'echo ======================================================',
    'echo.',
    'set "FOUND=0"',
    '',
    'call :sync "workbuddy"     "%USERPROFILE%\\.workbuddy\\projects" *.jsonl *.zst *.zstd',
    'call :sync "claude-code"   "%USERPROFILE%\\.claude\\projects" *.jsonl',
    'call :sync "qoder-cli"     "%USERPROFILE%\\.qoder\\projects" *.jsonl',
    'call :sync "codex-cli"     "%USERPROFILE%\\.codex\\sessions" *.jsonl *.zst *.zstd',
    'call :sync "gemini-cli"    "%USERPROFILE%\\.gemini\\tmp" *.json *.jsonl',
    'call :sync "continue"      "%USERPROFILE%\\.continue\\sessions" *.json *.jsonl',
    'call :sync "hermes"        "%USERPROFILE%\\.hermes\\sessions" *.jsonl *.db *.sqlite',
    'call :sync "dsh"           "%USERPROFILE%\\.dsh\\sessions" *.jsonl *.zst *.zstd',
    'call :sync "doubao-work"   "%LOCALAPPDATA%\\DoubaoWork\\User Data\\sdk_storage\\log" saman_frontend_*.log',
    'call :sync "opencode"      "%USERPROFILE%\\.local\\share\\opencode" *.db *.sqlite',
    'call :sync "qoder-desktop" "%APPDATA%\\Qoder" *.db *.sqlite *.vscdb',
    'call :sync "cursor"        "%APPDATA%\\Cursor\\User\\globalStorage" state.vscdb',
    'call :sync "windsurf"      "%APPDATA%\\Windsurf\\User\\globalStorage" state.vscdb',
    '',
    'echo.',
    'if "%FOUND%"=="0" (',
    '  echo [提示] 未在默认位置检测到已安装的 AI 工具日志。',
    ') else (',
    '  echo [完成] 共检测到 %FOUND% 个工具的日志目录，已增量汇总到:',
    '  echo        %DST%',
    '  echo.',
    '  echo 下一步：回到 TokenScope 网页 → 一键抓取 → 绑定「桌面\\TokenScope-Logs」。',
    '  echo 提示：豆包工作的历史日志会长期保留在 doubao-work 子目录中，不会被自动清理。',
    '  start "" explorer "%DST%"',
    ')',
    'echo.',
    'pause',
    'goto :eof',
    '',
    ':sync',
    'set "NAME=%~1"',
    'set "SRC=%~2"',
    'shift',
    'shift',
    'if not exist "%SRC%" goto :eof',
    'set "PAT=%1"',
    ':collect_pat',
    'shift',
    'if "%~1"=="" goto :do_copy',
    'set "PAT=%PAT% %1"',
    'goto :collect_pat',
    ':do_copy',
    'set /a FOUND+=1 >nul',
    'echo [汇总] %NAME%  ^<-  %SRC%',
    'robocopy "%SRC%" "%DST%\\%NAME%" %PAT% /S /XO /R:1 /W:1 /NP /NFL /NDL /NJH /NJS /XD node_modules .git tool-results Cache "Code Cache" GPUCache DawnCache Crashpad BlobStorage IndexedDB "Service Worker" /XF settings.json settings.local.json config.json auth.json credentials.json oauth_creds.json google_accounts.json mcp.json mcp_settings.json package.json package-lock.json tsconfig.json stats-cache.json saman_repair_* *.meta.* >nul',
    'if errorlevel 8 echo   [警告] %NAME% 部分文件可能被程序占用，已自动跳过',
    'goto :eof',
    '',
  ]
  return lines.join('\r\n')
}

/** 生成 macOS / Linux 一键汇总脚本（.sh，终端运行 sh tokenscope-collect.sh） */
export function buildUnixCollectSh(): string {
  return `#!/usr/bin/env bash
# TokenScope 本地用量日志一键汇总（纯本地，不联网）
set -u

DST="$HOME/Desktop/${COLLECT_DIR_NAME}"
mkdir -p "$DST"
FOUND=0

sync_dir() {
  local name="$1"
  local src="$2"
  shift 2
  [ -d "$src" ] || return 0
  FOUND=$((FOUND + 1))
  echo "[汇总] $name <- $src"
  local out="$DST/$name"
  mkdir -p "$out"
  local expr=()
  for pat in "$@"; do
    [ \${#expr[@]} -gt 0 ] && expr+=( -o )
    expr+=( -name "$pat" )
  done
  (
    cd "$src" || exit 0
    find . -type d \\( -name node_modules -o -name .git -o -name tool-results -o -name Cache -o -name GPUCache \\) -prune -o \\
      -type f \\( "\${expr[@]}" \\) \\
      ! -name 'settings*.json' ! -name 'config.json' ! -name 'auth.json' ! -name 'credentials.json' \\
      ! -name 'oauth_creds.json' ! -name 'mcp*.json' ! -name 'package*.json' ! -name 'saman_repair_*' \\
      -print0 | while IFS= read -r -d '' f; do
        target="$out/\${f#./}"
        mkdir -p "$(dirname "$target")"
        cp -p "$f" "$target" 2>/dev/null || true
      done
  )
}

sync_dir "workbuddy"     "$HOME/.workbuddy/projects" '*.jsonl' '*.zst' '*.zstd'
sync_dir "claude-code"   "$HOME/.claude/projects" '*.jsonl'
sync_dir "qoder-cli"     "$HOME/.qoder/projects" '*.jsonl'
sync_dir "codex-cli"     "$HOME/.codex/sessions" '*.jsonl' '*.zst' '*.zstd'
sync_dir "gemini-cli"    "$HOME/.gemini/tmp" '*.json' '*.jsonl'
sync_dir "continue"      "$HOME/.continue/sessions" '*.json' '*.jsonl'
sync_dir "hermes"        "$HOME/.hermes/sessions" '*.jsonl' '*.db' '*.sqlite'
sync_dir "dsh"           "$HOME/.dsh/sessions" '*.jsonl' '*.zst' '*.zstd'
sync_dir "doubao-work"   "$HOME/Library/Application Support/DoubaoWork/User Data/sdk_storage/log" 'saman_frontend_*.log'
sync_dir "opencode"      "$HOME/.local/share/opencode" '*.db' '*.sqlite'
sync_dir "qoder-desktop" "$HOME/Library/Application Support/Qoder" '*.db' '*.sqlite' '*.vscdb'
sync_dir "cursor"        "$HOME/Library/Application Support/Cursor/User/globalStorage" 'state.vscdb'
sync_dir "windsurf"      "$HOME/Library/Application Support/Windsurf/User/globalStorage" 'state.vscdb'

echo ""
if [ "$FOUND" -eq 0 ]; then
  echo "[提示] 未在默认位置检测到已安装的 AI 工具日志。"
else
  echo "[完成] 共检测到 $FOUND 个工具的日志目录，已汇总到: $DST"
  echo "下一步：回到 TokenScope 网页 -> 一键抓取 -> 绑定「桌面/${COLLECT_DIR_NAME}」。"
  command -v open >/dev/null 2>&1 && open "$DST" || true
fi
`
}

/** 触发浏览器下载脚本文件 */
export function downloadCollectScript(isWindows: boolean): string {
  const filename = isWindows ? 'tokenscope-collect.bat' : 'tokenscope-collect.sh'
  const content = isWindows ? buildWindowsCollectBat() : buildUnixCollectSh()
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return filename
}
