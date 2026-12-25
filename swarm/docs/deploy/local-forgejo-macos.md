# macOS 本地 Forgejo 部署、Google Drive 备份与 Orca / Agent 接入指南

本文档记录在 macOS 上部署单机轻量级 Git 托管服务（[Forgejo](https://forgejo.org/) + SQLite）、通过 `launchd` 定时向本机 Google Drive 做一致性快照备份，以及接入 Orca 和 Agent CLI/Skill 的可复现操作步骤。

> [!NOTE]
> 本文档为可复用的公开技术手册，不包含任何真实账号、邮箱、本机绝对路径或凭据。执行前请将 `<USER>`、`<WORK_DIR>`、`<GDRIVE_MY_DRIVE>`、`<FORGEJO_USER>` 替换为目标主机的实际值。

---

## 1. 适用场景与前置检查

适用场景：
- 需要在本机 macOS（Apple Silicon / Intel）搭建类 GitHub 的离线/本地仓库管理服务（Repo / Issue / PR / SSH / LFS），且希望资源占用极低（无需 Docker）。
- 希望把代码与数据库定期备份到本机挂载的 Google Drive for Desktop。
- 希望 Orca 与各类 Coding Agent 能直接操作该实例的仓库、Issue 与 PR。

部署前先做只读检查：

```bash
uname -m && sw_vers -productVersion
for cmd in brew sqlite3 git orca; do echo "$cmd: $(command -v $cmd || echo missing)"; done
lsof -iTCP:3000 -sTCP:LISTEN -n -P || echo "port 3000 free"
lsof -iTCP:2222 -sTCP:LISTEN -n -P || echo "port 2222 free"
ls -la "$HOME/Library/CloudStorage"
```

确认：
1. Homebrew 与 `git`、`sqlite3` 可用；
2. 本地 `3000`（HTTP）与 `2222`（内置 SSH）端口未被占用（冲突时可改为其他端口）；
3. Google Drive for Desktop 已挂载于 `~/Library/CloudStorage/GoogleDrive-<account>/<My Drive 或 我的云端硬盘>`。

---

## 2. 安装 Forgejo 并配置 `launchd` 自启

### 2.1 安装与目录初始化

**重要原则**：运行中的 SQLite 数据库与活跃 Git bare 仓库**不要**放在 Google Drive 同步目录内，否则实时双向同步遇到 WAL / `.lock` / packfile 并发写入极易造成库损坏或冲突副本。运行目录必须位于本地非同步路径（下称 `<WORK_DIR>`，例如 `$HOME/local-forgejo`）。

```bash
brew install forgejo
forgejo --version

WORK_DIR="$HOME/local-forgejo"
mkdir -p "$WORK_DIR"/{custom/conf,data,repositories,log,bin,tmp}
```

### 2.2 生成配置并初始化数据库

```bash
WORK_DIR="$HOME/local-forgejo"
CONF="$WORK_DIR/custom/conf/app.ini"
FORGEJO_BIN="$(command -v forgejo)"

SECRET_KEY=$("$FORGEJO_BIN" generate secret SECRET_KEY)
INTERNAL_TOKEN=$("$FORGEJO_BIN" generate secret INTERNAL_TOKEN)
JWT_SECRET=$("$FORGEJO_BIN" generate secret JWT_SECRET)
LFS_JWT_SECRET=$("$FORGEJO_BIN" generate secret JWT_SECRET)

cat > "$CONF" <<EOF
APP_NAME = Local GitHub (Forgejo)
RUN_USER = $(whoami)
RUN_MODE = prod
WORK_PATH = $WORK_DIR

[server]
PROTOCOL = http
HTTP_ADDR = 127.0.0.1
HTTP_PORT = 3000
DOMAIN = 127.0.0.1
ROOT_URL = http://127.0.0.1:3000/
APP_DATA_PATH = $WORK_DIR/data
START_SSH_SERVER = true
SSH_DOMAIN = 127.0.0.1
SSH_LISTEN_HOST = 127.0.0.1
SSH_PORT = 2222
SSH_LISTEN_PORT = 2222
LFS_START_SERVER = true

[database]
DB_TYPE = sqlite3
PATH = $WORK_DIR/data/forgejo.db

[repository]
ROOT = $WORK_DIR/repositories
DEFAULT_BRANCH = main

[security]
INSTALL_LOCK = true
SECRET_KEY = $SECRET_KEY
INTERNAL_TOKEN = $INTERNAL_TOKEN

[oauth2]
JWT_SECRET = $JWT_SECRET

[server.lfs]
JWT_SECRET = $LFS_JWT_SECRET

[service]
DISABLE_REGISTRATION = false
REQUIRE_SIGNIN_VIEW = false

[log]
ROOT_PATH = $WORK_DIR/log
MODE = file
LEVEL = Info
EOF
chmod 600 "$CONF"

FORGEJO_WORK_DIR="$WORK_DIR" "$FORGEJO_BIN" --config "$CONF" migrate
```

### 2.3 配置 `launchd` 开机自启

写入 `~/Library/LaunchAgents/local.forgejo.plist`（将 `/Users/<USER>` 和 `/opt/homebrew/bin/forgejo` 按本机实际路径替换）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>local.forgejo</string>
    <key>ProgramArguments</key>
    <array>
        <string>/opt/homebrew/bin/forgejo</string>
        <string>web</string>
        <string>--work-path</string>
        <string>/Users/<USER>/local-forgejo</string>
        <string>--config</string>
        <string>/Users/<USER>/local-forgejo/custom/conf/app.ini</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>FORGEJO_WORK_DIR</key>
        <string>/Users/<USER>/local-forgejo</string>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>WorkingDirectory</key>
    <string>/Users/<USER>/local-forgejo</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/Users/<USER>/local-forgejo/log/launchd-stdout.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/<USER>/local-forgejo/log/launchd-stderr.log</string>
</dict>
</plist>
```

加载并验证：

```bash
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.forgejo.plist"
curl -fsS http://127.0.0.1:3000/api/v1/version
```

浏览器打开 `http://127.0.0.1:3000/user/sign_up` 注册首个账号（自动成为管理员）。注册完成后可将 `app.ini` 中 `DISABLE_REGISTRATION` 改为 `true` 并重启服务：

```bash
launchctl kickstart -k "gui/$(id -u)/local.forgejo"
```

---

## 3. Google Drive 定时备份与恢复

### 3.1 备份脚本

使用 `forgejo dump` 先在本地 `tmp/` 生成一致性归档（包含 `app.ini`、`forgejo-db.sql`、仓库与附件），再原子拷贝至 Google Drive 并回读校验 SHA-256，最后按保留份数滚动清理。

将以下脚本保存为 `~/local-forgejo/bin/backup-to-gdrive.sh` 并 `chmod +x`（将 `<GDRIVE_MY_DRIVE>` 替换为本机路径，如 `$HOME/Library/CloudStorage/GoogleDrive-<account>/My Drive` 或 `我的云端硬盘`）：

```bash
#!/usr/bin/env bash
set -euo pipefail

WORK_DIR="$HOME/local-forgejo"
CONF="$WORK_DIR/custom/conf/app.ini"
TMP_DIR="$WORK_DIR/tmp"
LOG_FILE="$WORK_DIR/log/backup.log"
GDRIVE_ROOT="<GDRIVE_MY_DRIVE>"
DEST_DIR="$GDRIVE_ROOT/Backups/forgejo"
KEEP_COUNT="${FORGEJO_BACKUP_KEEP:-28}"
FORGEJO_BIN="/opt/homebrew/bin/forgejo"

mkdir -p "$TMP_DIR" "$(dirname "$LOG_FILE")"

log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" | tee -a "$LOG_FILE"
}

if [[ ! -d "$GDRIVE_ROOT" ]]; then
  log "ERROR: Google Drive mount not found at $GDRIVE_ROOT"
  exit 1
fi
mkdir -p "$DEST_DIR"

STAMP="$(date '+%Y%m%d-%H%M%S')"
ARCHIVE_NAME="forgejo-backup-${STAMP}.tar.gz"
STAGE_ARCHIVE="$TMP_DIR/$ARCHIVE_NAME"
DEST_ARCHIVE="$DEST_DIR/$ARCHIVE_NAME"
DEST_TMP="$DEST_DIR/.${ARCHIVE_NAME}.tmp"
DEST_SHA="$DEST_ARCHIVE.sha256"

cleanup() {
  rm -f "$STAGE_ARCHIVE" "$DEST_TMP"
}
trap cleanup EXIT

log "Starting Forgejo dump -> $ARCHIVE_NAME"
FORGEJO_WORK_DIR="$WORK_DIR" "$FORGEJO_BIN" dump \
  --work-path "$WORK_DIR" \
  --config "$CONF" \
  --tempdir "$TMP_DIR" \
  --type tar.gz \
  --file "$STAGE_ARCHIVE" >>"$LOG_FILE" 2>&1

SRC_SHA="$(shasum -a 256 "$STAGE_ARCHIVE" | awk '{print $1}')"
SIZE_BYTES="$(stat -f %z "$STAGE_ARCHIVE")"

cp "$STAGE_ARCHIVE" "$DEST_TMP"
mv "$DEST_TMP" "$DEST_ARCHIVE"

DST_SHA="$(shasum -a 256 "$DEST_ARCHIVE" | awk '{print $1}')"
if [[ "$SRC_SHA" != "$DST_SHA" ]]; then
  rm -f "$DEST_ARCHIVE"
  log "ERROR: SHA256 mismatch after copy (src=$SRC_SHA dst=$DST_SHA)"
  exit 1
fi
printf '%s  %s\n' "$DST_SHA" "$ARCHIVE_NAME" > "$DEST_SHA"
log "Backup verified: $DEST_ARCHIVE (${SIZE_BYTES} bytes, sha256=${DST_SHA})"

cd "$DEST_DIR"
OLD_FILES="$(ls -1t forgejo-backup-*.tar.gz 2>/dev/null | tail -n +"$((KEEP_COUNT + 1))" || true)"
if [[ -n "$OLD_FILES" ]]; then
  while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    rm -f "$DEST_DIR/$f" "$DEST_DIR/$f.sha256"
    log "Pruned old backup: $f"
  done <<< "$OLD_FILES"
fi
```

### 3.2 `launchd` 定时任务（每 6 小时一次）

写入 `~/Library/LaunchAgents/local.forgejo.backup.plist`：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>local.forgejo.backup</string>
    <key>ProgramArguments</key>
    <array>
        <string>/Users/<USER>/local-forgejo/bin/backup-to-gdrive.sh</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>StartInterval</key>
    <integer>21600</integer>
    <key>StandardOutPath</key>
    <string>/Users/<USER>/local-forgejo/log/backup-launchd-stdout.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/<USER>/local-forgejo/log/backup-launchd-stderr.log</string>
</dict>
</plist>
```

加载并实测一次：

```bash
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.forgejo.backup.plist"
"$HOME/local-forgejo/bin/backup-to-gdrive.sh"
```

### 3.3 从备份包恢复

1. 停止 Forgejo 服务：`launchctl bootout "gui/$(id -u)/local.forgejo"`
2. 校验备份包完整度：
   ```bash
   cd "<GDRIVE_MY_DRIVE>/Backups/forgejo"
   shasum -a 256 -c forgejo-backup-<STAMP>.tar.gz.sha256
   ```
3. 解压到临时目录，分别还原 `custom/conf/app.ini`、`data/`、`repositories/`（如库结构变化可用 `forgejo-db.sql` 重建 SQLite 数据库），并执行：
   ```bash
   FORGEJO_WORK_DIR="$HOME/local-forgejo" forgejo --config "$HOME/local-forgejo/custom/conf/app.ini" admin regenerate hooks
   ```
4. 重新启动 `local.forgejo` LaunchAgent 并验证 `curl -fsS http://127.0.0.1:3000/api/v1/version`。

---

## 4. Agent 直接操作配置（CLI + 免密 Git + Skill）

### 4.1 生成本地 API Token

无需手点网页，直接用 `forgejo admin` 为管理员用户生成 token 并保存（权限 `600`）：

```bash
TOKEN=$(FORGEJO_WORK_DIR="$HOME/local-forgejo" forgejo \
  --work-path "$HOME/local-forgejo" \
  --config "$HOME/local-forgejo/custom/conf/app.ini" \
  admin user generate-access-token \
  --username "<FORGEJO_USER>" \
  --token-name agent-cli \
  --scopes all \
  --raw | tail -n 1)

printf '%s\n' "$TOKEN" > "$HOME/local-forgejo/custom/conf/api-token"
chmod 600 "$HOME/local-forgejo/custom/conf/api-token"
```

### 4.2 仅绑定 `127.0.0.1:3000` 的 Git 凭据助手

避免 Agent 对私有仓库执行 `git clone` / `git push` 时卡在交互式密码提示，同时不影响 GitHub 等其他远程：

```bash
cat > "$HOME/local-forgejo/bin/git-credential-forgejo.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ "${1:-}" == "get" ]] || exit 0
TOKEN_FILE="$HOME/local-forgejo/custom/conf/api-token"
[[ -f "$TOKEN_FILE" ]] || exit 0
printf 'username=%s\n' "<FORGEJO_USER>"
printf 'password=%s\n' "$(head -n 1 "$TOKEN_FILE" | tr -d '\r\n')"
EOF
chmod +x "$HOME/local-forgejo/bin/git-credential-forgejo.sh"
git config --global 'credential.http://127.0.0.1:3000.helper' "$HOME/local-forgejo/bin/git-credential-forgejo.sh"
```

### 4.3 `fj` CLI 与共享 Skill

在 `~/local-forgejo/bin/fj` 放置零依赖 Python REST API CLI 并软链到 `~/.local/bin/fj`，提供 `--json` 结构化输出，支持：
- `fj auth status / init-token / set-token`
- `fj repo list / create / view / delete`
- `fj issue list / view / create / comment / close / reopen`
- `fj pr list / view / create / comment / merge`
- `fj api <METHOD> <path> [--data '<json>']`

同时在 `~/.agents/skills/local-forgejo/SKILL.md` 注册共享 Skill，使 Orca 中的各类 Agent 自动获知 `fj` 命令约定与备份入口。

---

## 5. 接入 Orca

### 5.1 注册仓库到 Orca

```bash
fj repo create my-project --auto-init --private --json
git clone http://127.0.0.1:3000/<FORGEJO_USER>/my-project.git ~/apps/my-project
orca repo add ~/apps/my-project
```

注册后，Worktree、Diff、终端与多 Agent 编排均可原生使用。

### 5.2 启用 Orca 内置的 Gitea / Forgejo PR 能力

Orca 在 `orca/src/main/gitea/` 已内置了自建 Gitea / Forgejo 的远程解析、Worktree 卡片 PR 状态角标与 PR 创建能力，只需在 Orca 启动环境中提供：

```bash
ORCA_GITEA_TOKEN="$(head -n 1 "$HOME/local-forgejo/custom/conf/api-token")"
# 可选：显式指定 API 基址（不设时自动由 git remote 推导）
ORCA_GITEA_API_BASE_URL="http://127.0.0.1:3000/api/v1"
```

> 更完整的 GitHub 能力对齐（设置页鉴权、PR 评论、一键合并、Tasks 面板 Issue CRUD、Auto Evolve）由 Issue `#532` 跟踪。

---

## 6. 常用运维与排障

| 场景 | 命令 |
| --- | --- |
| 查看服务状态 | `launchctl list \| grep local.forgejo` |
| 重启 Forgejo | `launchctl kickstart -k "gui/$(id -u)/local.forgejo"` |
| 查看服务日志 | `tail -n 50 ~/local-forgejo/log/forgejo.log ~/local-forgejo/log/launchd-stderr.log` |
| 手动触发备份 | `~/local-forgejo/bin/backup-to-gdrive.sh` |
| 查看备份日志 | `tail -n 50 ~/local-forgejo/log/backup.log` |
| 验证 CLI 与鉴权 | `fj auth status --json` |
