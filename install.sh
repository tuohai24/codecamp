#!/usr/bin/env bash
# CodeCamp 一键安装 / 管理（Linux / macOS / Windows Git Bash）
#
#   在项目目录里直接运行：  ./install.sh          # 打开管理菜单（安装/升级/修复/卸载…）
#                           ./install.sh install  # 跳过菜单，直接安装并启动
#                           ./install.sh update   # 更新到最新版（自动备份数据）
#                           ./install.sh repair   # 修复安装（体检 + 重启自检）
#                           ./install.sh uninstall  # 卸载（保留数据）
#                           ./install.sh status
#
#   远程一键安装：   curl -fsSL https://raw.githubusercontent.com/tuohai24/codecamp/main/install.sh | bash
#   远程一键更新：   curl -fsSL https://raw.githubusercontent.com/tuohai24/codecamp/main/install.sh | bash -s -- update
#   指定端口等参数： 在上面的命令后加  -s -- --port 8080
#
#   缺少 Node.js 时会询问是否自动下载一份（只装在 ~/.codecamp/node，不动系统环境）：
#     ./install.sh --yes            # 无人值守，缺依赖直接装
#     ./install.sh --no-install     # 只检查不安装，缺依赖就报错退出
#   没有 git 时会自动改用源码压缩包下载，不强制安装 git。
set -euo pipefail

REPO_URL="${CODECAMP_REPO:-https://github.com/tuohai24/codecamp}"
REPO_BRANCH="${CODECAMP_BRANCH:-main}"
TARGET="${CODECAMP_DIR:-$HOME/codecamp}"

NODE_MIN_MAJOR=22
NODE_MIN_MINOR=5
# 自动安装的 Node 放在这里：不动系统的 node，卸载时删掉这个目录即可
NODE_HOME="${CODECAMP_NODE_HOME:-$HOME/.codecamp/node}"

ASSUME_YES=0
NO_INSTALL=0
if [ "${CODECAMP_AUTO_INSTALL:-0}" = "1" ]; then ASSUME_YES=1; fi

# 判断是不是「在终端里直接运行脚本、且一个参数都没带」：
# 这种情况进管理菜单；curl | bash 拿不到脚本文件，保持原来的一键安装行为。
BARE_MENU=0
if [ "$#" -eq 0 ] && [ -t 0 ] && [ -t 1 ]; then
  _self="${BASH_SOURCE[0]:-}"
  if [ -n "$_self" ] && [ -f "$_self" ]; then BARE_MENU=1; fi
fi

say() { printf '%s\n' "$*"; }

# ---------- 路径安全校验：任何 rm -rf 之前都要过这一关 ----------
# 规范化路径：存在就解析符号链接，不存在就取最近的已存在父目录再拼回剩余部分
norm_path() {
  local p="${1:-}" cur rest
  [ -n "$p" ] || return 1
  # Git Bash 下把 C:\... 转成 /c/...，后面的深度 / 比较才能正确
  case "$p" in
    [A-Za-z]: | [A-Za-z]:[\\/]*)
      if command -v cygpath >/dev/null 2>&1; then
        p="$(cygpath -u "$p" 2>/dev/null || printf '%s' "$p")"
      fi
      ;;
  esac
  case "$p" in
    /*) ;;
    *) p="$(pwd)/$p" ;;
  esac
  if [ -d "$p" ]; then
    ( cd -P -- "$p" 2>/dev/null && pwd -P )
    return 0
  fi
  cur="$p"
  rest=""
  while [ ! -d "$cur" ] && [ "$cur" != "/" ] && [ "$cur" != "." ]; do
    rest="/$(basename "$cur")$rest"
    cur="$(dirname "$cur")"
  done
  if [ -d "$cur" ]; then
    local base
    base="$( cd -P -- "$cur" 2>/dev/null && pwd -P )"
    [ "$base" = "/" ] && base=""
    printf '%s%s' "$base" "$rest"
  else
    printf '%s' "$p"
  fi
}

# 路径深度：/a/b/c -> 3；C:\ -> 0（Git Bash 下是 /c）
path_depth() {
  local p="${1:-}" n=0 seg
  p="${p#/}"
  p="${p%/}"
  if [ -z "$p" ]; then
    printf '0'
    return 0
  fi
  local IFS=/
  for seg in $p; do
    [ -n "$seg" ] && n=$((n + 1))
  done
  printf '%s' "$n"
}

# 返回 0 表示「绝对不许删」：系统目录、根目录、用户主目录、盘符根
is_forbidden_removal_path() {
  local p="${1:-}" home_norm=""
  case "$p" in
    '' | / | /usr | /usr/local | /opt | /home | /root) return 0 ;;
    /c | /c/ | /c/Program\ Files | "/c/Program Files (x86)") return 0 ;;
    [A-Za-z]: | [A-Za-z]:\\ | [A-Za-z]:/) return 0 ;;
    [A-Za-z]:\\Program\ Files | [A-Za-z]:/Program\ Files) return 0 ;;
  esac
  if [ -n "${HOME:-}" ]; then
    home_norm="$(norm_path "$HOME" 2>/dev/null || true)"
    [ -n "$home_norm" ] || home_norm="$HOME"
    if [ "$p" = "$home_norm" ] || [ "${p%/}" = "${home_norm%/}" ]; then return 0; fi
  fi
  return 1
}

# 校验「自动安装的 Node 目录」是否允许整体删除
validate_node_home_removal() {
  local p="${1:-}" what="${2:-自动安装的 Node 目录}" full depth
  if [ -z "$p" ]; then
    say "  [拒绝] ${what} 路径为空（HOME / CODECAMP_NODE_HOME 可能没有设置），不会删除。"
    return 1
  fi
  full="$(norm_path "$p" 2>/dev/null || printf '%s' "$p")"
  [ -n "$full" ] || full="$p"
  if is_forbidden_removal_path "$p" || is_forbidden_removal_path "$full"; then
    say "  [拒绝] ${what} 指向系统目录或用户主目录（$full），不会删除。"
    return 1
  fi
  depth="$(path_depth "$full")"
  if [ "$depth" -lt 3 ]; then
    say "  [拒绝] ${what} 路径太浅（$full，深度 $depth < 3），不会删除。"
    return 1
  fi
  if [ ! -d "$full" ]; then
    say "  [拒绝] ${what} 不存在（$full），不做删除。"
    return 1
  fi
  if [ ! -f "$full/bin/node" ] && [ ! -f "$full/node.exe" ]; then
    say "  [拒绝] $full 里没有 bin/node（或 node.exe），不像是自动安装的 Node，不会删除。"
    return 1
  fi
  return 0
}

# 校验 CodeCamp 安装目录是否允许整体删除
validate_install_dir_removal() {
  local p="${1:-}" what="${2:-安装目录}" full depth
  if [ -z "$p" ]; then
    say "  [拒绝] ${what} 路径为空，不会删除。"
    return 1
  fi
  full="$(norm_path "$p" 2>/dev/null || printf '%s' "$p")"
  [ -n "$full" ] || full="$p"
  if [ "$full" = "/" ] || is_forbidden_removal_path "$p" || is_forbidden_removal_path "$full"; then
    say "  [拒绝] ${what} 是根目录 / 用户主目录或系统目录（$full），不会删除。"
    return 1
  fi
  depth="$(path_depth "$full")"
  if [ "$depth" -lt 2 ]; then
    say "  [拒绝] ${what} 路径太浅（$full，深度 $depth < 2），不会删除。"
    return 1
  fi
  if [ ! -d "$full" ]; then
    say "  [拒绝] ${what} 不存在（$full），不做删除。"
    return 1
  fi
  if [ ! -f "$full/package.json" ] && [ ! -d "$full/.git" ]; then
    say "  [拒绝] $full 里既没有 package.json 也没有 .git，不像是 CodeCamp 安装目录，不会删除。"
    return 1
  fi
  return 0
}

# 以 root 运行时给 5 秒反悔时间（不直接退出，避免破坏容器 / CI 里的用法）
root_warning() {
  if [ "${CODECAMP_ALLOW_ROOT:-0}" = "1" ]; then return 0; fi
  if [ "$(id -u 2>/dev/null || echo 1)" != "0" ]; then return 0; fi
  say ""
  say "================================================================"
  say "  警告：正在以 root 身份运行 CodeCamp 安装脚本"
  say "  · 服务会以 root 权限运行，任何 Web 漏洞都可能变成整机权限"
  say "  · 建议用普通用户运行；容器 / CI 里确实需要 root 时，"
  say "    请设置 CODECAMP_ALLOW_ROOT=1 再执行，可跳过本等待"
  say "  · 不要把服务直接暴露到公网，除非已经修改了默认密码"
  say "  5 秒内按 Ctrl-C 可以取消，否则继续…"
  say "================================================================"
  say ""
  local i
  for i in 5 4 3 2 1; do
    printf '  %s 秒后继续（Ctrl-C 取消）…\n' "$i"
    sleep 1
  done
  say ""
  return 0
}

# sha256：Linux 一般有 sha256sum，macOS 自带 shasum；都没有就返回 1
sha256_of() {
  local f="${1:-}"
  [ -f "$f" ] || return 1
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$f" 2>/dev/null | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$f" 2>/dev/null | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$f" 2>/dev/null | sed 's/.*= *//'
  else
    return 1
  fi
}

# 打印下载脚本的 sha256；设置了 CODECAMP_SETUP_SHA256 时校验，不一致直接中止
verify_setup_sha256() {
  local file="${1:-}" want got
  want="${CODECAMP_SETUP_SHA256:-}"
  got="$(sha256_of "$file" || true)"
  if [ -n "$got" ]; then
    say "  scripts/setup.js sha256：$got"
  else
    say "  （本机没有 sha256sum / shasum / openssl，无法显示 sha256）"
  fi
  if [ -n "$want" ]; then
    if [ -z "$got" ]; then
      say "  已设置 CODECAMP_SETUP_SHA256，但本机没有可用的 sha256 工具，无法校验，已中止。"
      return 1
    fi
    want="$(printf '%s' "$want" | tr 'A-Z' 'a-z')"
    got="$(printf '%s' "$got" | tr 'A-Z' 'a-z')"
    if [ "$want" != "$got" ]; then
      say "  scripts/setup.js 的 sha256 与 CODECAMP_SETUP_SHA256 不一致，已中止。"
      say "    期望：$want"
      say "    实际：$got"
      return 1
    fi
    say "  sha256 校验通过（与 CODECAMP_SETUP_SHA256 一致）"
  fi
  return 0
}

# ---------- 解析本脚本自己的参数，其余原样交给 scripts/setup.js ----------
PASS_ARGS=()
for arg in "$@"; do
  case "$arg" in
    -y | --yes | -Yes)
      ASSUME_YES=1
      PASS_ARGS+=("--yes")
      ;;
    --no-install | --no-deps)
      NO_INSTALL=1
      ;;
    -h | --help)
      # 打印脚本开头的注释作为帮助（从第 2 行起，遇到第一行非注释就停）
      awk 'NR > 1 { if (/^#/) { sub(/^# ?/, ""); print; next } else exit }' "$0" 2>/dev/null || true
      say ""
      say "子命令：menu（菜单） install update repair uninstall start stop restart status logs passwd service"
      say "交给 setup.js 的参数：--port N   --host H   --foreground   --service   --purge   --no-start   --yes   --force   --tarball   --code"
      exit 0
      ;;
    *) PASS_ARGS+=("$arg") ;;
  esac
done

# update 时不能在装依赖前就 git pull：要先停服务、备份数据库，再换代码。
# 这里只解析意图，真正的拉取交给 scripts/setup.js 的 update 命令。
WANTS_UPDATE=0
WANTS_MENU=0
for a in ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}; do
  [ "$a" = "update" ] && WANTS_UPDATE=1
  [ "$a" = "menu" ] && WANTS_MENU=1
done

# 以 root 身份运行时给出醒目提醒（5 秒内可 Ctrl-C 取消，不直接退出）
root_warning

# ---------- 通用小工具 ----------
# Windows 的 Git Bash 里 TMPDIR 常常是 "C:\Users\...\Temp"，
# 直接拼 "/xxx" 会得到混合路径，后面 rm 会被安全删除策略拒绝。
tmpdir() {
  local d="${TMPDIR:-/tmp}"
  case "$d" in
    [A-Za-z]:[\\/]*) d="$(cygpath -u "$d" 2>/dev/null || true)" ;;
  esac
  [ -n "$d" ] && [ -d "$d" ] || d=/tmp
  printf '%s' "$d"
}

download() { # download <url> <输出文件>
  if command -v curl >/dev/null 2>&1; then
    if [ -t 2 ]; then
      curl -fL --retry 3 --retry-delay 1 --connect-timeout 15 --progress-bar -o "$2" "$1"
    else
      curl -fsSL --retry 3 --retry-delay 1 --connect-timeout 15 -o "$2" "$1"
    fi
  elif command -v wget >/dev/null 2>&1; then
    wget -q --tries=3 --timeout=20 -O "$2" "$1"
  else
    return 127
  fi
}

can_download() {
  command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1
}

confirm() { # confirm "问题" -> 默认选是
  local ans=""
  if [ "$NO_INSTALL" = 1 ]; then return 1; fi
  if [ "$ASSUME_YES" = 1 ]; then
    say "  $1 自动继续（--yes）"
    return 0
  fi
  if [ -t 0 ]; then
    printf '  %s [Y/n] ' "$1"
    read -r ans || ans=""
  elif { exec 9<>/dev/tty; } 2>/dev/null; then
    # curl | bash 时 stdin 是脚本本身，改从终端读
    printf '  %s [Y/n] ' "$1" >&9
    read -r ans <&9 || ans=""
    exec 9>&-
  else
    say "  $1 非交互模式，自动继续（想跳过请加 --no-install）"
    return 0
  fi
  case "$ans" in
    '' | [Yy] | [Yy][Ee][Ss]) return 0 ;;
    *) return 1 ;;
  esac
}

version_ok() { # version_ok 22.22.2
  local v="${1:-}" major minor rest
  [ -n "$v" ] || return 1
  major="${v%%.*}"
  rest="${v#*.}"
  minor="${rest%%.*}"
  case "$major" in '' | *[!0-9]*) return 1 ;; esac
  case "$minor" in '' | *[!0-9]*) minor=0 ;; esac
  if [ "$major" -gt "$NODE_MIN_MAJOR" ]; then return 0; fi
  if [ "$major" -eq "$NODE_MIN_MAJOR" ] && [ "$minor" -ge "$NODE_MIN_MINOR" ]; then return 0; fi
  return 1
}

node_version_of() {
  [ -n "${1:-}" ] || return 0
  "$1" -p 'process.versions.node' 2>/dev/null || true
}

private_node_bin() {
  local p
  for p in "$NODE_HOME/bin/node" "$NODE_HOME/node.exe"; do
    if [ -x "$p" ]; then
      printf '%s' "$p"
      return 0
    fi
  done
  return 1
}

# ---------- 找到 / 补上项目代码 ----------
ROOT=""
SELF="${BASH_SOURCE[0]:-}"
if [ -n "$SELF" ] && [ -f "$SELF" ]; then
  ROOT="$(cd "$(dirname "$SELF")" && pwd)"
  [ -f "$ROOT/server.js" ] || ROOT=""
fi

# 从源码压缩包取代码（不需要 git）
fetch_tarball() {
  if ! can_download; then
    say ""
    say "没有 git / curl / wget，无法自动下载代码。"
    say "请手机或浏览器打开 $REPO_URL → Code → Download ZIP，解压后进入目录运行 ./install.sh"
    exit 1
  fi

  local slug url tmp src
  slug="${REPO_URL#https://github.com/}"
  slug="${slug%.git}"
  slug="${slug%/}"
  url="${CODECAMP_TARBALL:-https://codeload.github.com/$slug/tar.gz/refs/heads/$REPO_BRANCH}"

  tmp="$(mktemp -d "$(tmpdir)/cc-src.XXXXXX")"
  say "正在下载源码包 $url"
  if ! download "$url" "$tmp/src.tar.gz"; then
    rm -rf "$tmp"
    say "源码包下载失败，请检查网络后重试，或手动 clone 后运行 ./install.sh"
    exit 1
  fi

  mkdir -p "$(dirname "$TARGET")"
  tar -xzf "$tmp/src.tar.gz" -C "$tmp"
  src="$(find "$tmp" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -z "$src" ] || [ ! -f "$src/server.js" ]; then
    rm -rf "$tmp"
    say "源码包解压后没有找到 server.js，请手动下载安装。"
    exit 1
  fi
  # git clone 中途失败留下的空壳目录先清掉（只能删空目录，或确认是 CodeCamp 的目录）
  if [ -d "$TARGET" ] && [ ! -f "$TARGET/server.js" ]; then
    case "$(ls -A "$TARGET" 2>/dev/null)" in
      '')
        if validate_install_dir_removal "$TARGET" "已存在的安装目录"; then
          rmdir -- "$TARGET" 2>/dev/null || true
        else
          rm -rf "$tmp"
          say "  $TARGET 是空目录，但没有 package.json / .git，为安全起见不自动删除。"
          say "  确认无用后可手动删除：rmdir \"$TARGET\"；或用 CODECAMP_DIR=/其它路径。"
          exit 1
        fi
        ;;
      .git)
        if ! validate_install_dir_removal "$TARGET" "已存在的安装目录"; then
          rm -rf "$tmp"
          say "为安全起见不删除 $TARGET，请手动检查后重试。"
          exit 1
        fi
        rm -rf -- "$TARGET"
        ;;
    esac
  fi
  if [ -e "$TARGET" ]; then
    rm -rf "$tmp"
    say "目录 $TARGET 已存在且不是 CodeCamp，请用 CODECAMP_DIR=/其它路径 指定安装位置。"
    exit 1
  fi
  mv "$src" "$TARGET"
  rm -rf "$tmp"
  ROOT="$TARGET"
  say "已解压到 $ROOT"
}

if [ -z "$ROOT" ]; then
  # 更新：只要目标目录里已经是一份完整安装，就交给 update 流程，
  # 不管它有没有 .git（压缩包安装也需要能一键更新）
  if [ "$WANTS_UPDATE" = 1 ] && [ -f "$TARGET/server.js" ]; then
    say "检测到已有安装目录 $TARGET，交给更新流程（会先备份数据库）…"
    ROOT="$TARGET"
  elif [ -d "$TARGET/.git" ]; then
    # 不要在这里直接 git pull：正在运行的实例可能正读着代码文件。
    # 交给 setup.js update 走「停服 → 备份数据库 → 拉代码 → 重启」。
    ROOT="$TARGET"
    if [ -f "$ROOT/scripts/setup.js" ]; then
      say "检测到已有安装目录 $TARGET，交给更新流程（停服 → 备份数据库 → 拉代码 → 重启）…"
      # 本次就是要 update 时不用提前跑一遍，最后的 exec 会执行它
      if [ "$WANTS_UPDATE" != 1 ]; then NEED_UPDATE=1; fi
    else
      say "检测到已有安装目录 $TARGET，但缺少 scripts/setup.js，无法自动更新。"
      say "  请手动更新：git -C \"$TARGET\" pull --ff-only，或重新运行 ./install.sh update"
    fi
  elif command -v git >/dev/null 2>&1; then
    say "正在下载 CodeCamp 到 $TARGET …"
    if git clone --depth 1 "$REPO_URL" "$TARGET"; then
      ROOT="$TARGET"
    else
      say "  git clone 没有成功，改用源码压缩包（无需 git）…"
      fetch_tarball
    fi
  else
    say "没有检测到 git，改用源码压缩包下载（无需 git）…"
    fetch_tarball
  fi
fi

# 已有 .git 但不完整的目录：交给 update 补代码，所以这里先不判 server.js
if [ ! -f "$ROOT/server.js" ] && [ "${NEED_UPDATE:-0}" != 1 ] && [ "$WANTS_UPDATE" != 1 ]; then
  say "安装目录不完整（缺少 server.js）：$ROOT"
  exit 1
fi

# ---------- 检查 / 安装 Node.js ----------
DIST_OS=""
DIST_ARCH=""

detect_platform() {
  local os arch
  os="$(uname -s 2>/dev/null || echo unknown)"
  arch="$(uname -m 2>/dev/null || echo unknown)"
  case "$os" in
    Linux*) DIST_OS=linux ;;
    Darwin*) DIST_OS=darwin ;;
    MINGW* | MSYS* | CYGWIN*) DIST_OS=win ;;
    *) DIST_OS="" ;;
  esac
  case "$arch" in
    x86_64 | amd64 | x64) DIST_ARCH=x64 ;;
    aarch64 | arm64) DIST_ARCH=arm64 ;;
    armv7l | armv7) DIST_ARCH=armv7l ;;
    *) DIST_ARCH="" ;;
  esac
  [ -n "$DIST_OS" ] && [ -n "$DIST_ARCH" ]
}

latest_node_version() {
  local tmp url ver
  tmp="$(mktemp "$(tmpdir)/cc-nodeidx.XXXXXX")" || return 1
  # 官方源优先，国内镜像兜底
  for url in "https://nodejs.org/dist/index.json" "https://npmmirror.com/mirrors/node/index.json"; do
    if download "$url" "$tmp" 2>/dev/null; then
      ver="$(grep -o '"version":"v22\.[0-9][0-9.]*"' "$tmp" | head -n 1 | sed 's/.*"v\(.*\)"/\1/' || true)"
      if [ -n "$ver" ]; then
        rm -f "$tmp"
        printf '%s' "$ver"
        return 0
      fi
    fi
  done
  # 兜底：从校验文件里挑版本号
  for url in "https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt" "https://npmmirror.com/mirrors/node/latest-v22.x/SHASUMS256.txt"; do
    if download "$url" "$tmp" 2>/dev/null; then
      ver="$(grep -o 'node-v22\.[0-9][0-9.]*' "$tmp" | head -n 1 | sed 's/node-v//' || true)"
      if [ -n "$ver" ]; then
        rm -f "$tmp"
        printf '%s' "$ver"
        return 0
      fi
    fi
  done
  rm -f "$tmp"
  return 1
}

node_home_replaceable() {
  # 不存在 / 空目录：没有东西可删，可以直接用
  if [ ! -e "$NODE_HOME" ]; then return 0; fi
  if [ ! -d "$NODE_HOME" ]; then return 1; fi
  if [ -z "$(ls -A "$NODE_HOME" 2>/dev/null)" ]; then return 0; fi
  # 非空目录：必须通过安全校验（不是系统目录、深度够、里面确实有 node）
  validate_node_home_removal "$NODE_HOME" "自动安装的 Node 目录"
}

install_node() {
  say ""
  say "准备下载 Node.js ${NODE_MIN_MAJOR}.x（只放到 $NODE_HOME，不影响系统里已有的 Node）"

  if ! can_download; then
    say "  没有 curl / wget，无法自动下载。请手动安装：https://nodejs.org/zh-cn/download"
    return 1
  fi
  if ! detect_platform; then
    say "  无法识别当前系统（$(uname -s 2>/dev/null)/$(uname -m 2>/dev/null)），请手动安装 Node.js。"
    return 1
  fi

  local ver file tmp url okdl src
  if ! ver="$(latest_node_version)"; then
    say "  取不到 Node.js 版本列表（可能是网络受限），请手动安装：https://nodejs.org/zh-cn/download"
    return 1
  fi
  file="node-v${ver}-${DIST_OS}-${DIST_ARCH}"
  case "$DIST_OS" in
    win) file="${file}.zip" ;;
    *) file="${file}.tar.gz" ;;
  esac
  say "  版本 v${ver}（${DIST_OS}-${DIST_ARCH}）"

  tmp="$(mktemp -d "$(tmpdir)/cc-node.XXXXXX")" || return 1
  okdl=""
  for url in "https://nodejs.org/dist/v${ver}/${file}" "https://npmmirror.com/mirrors/node/v${ver}/${file}"; do
    if download "$url" "$tmp/$file"; then
      okdl=1
      break
    fi
    say "  下载失败，换下一个源…"
  done
  if [ -z "$okdl" ]; then
    say "  下载 $file 失败，请手动安装 Node.js 后重试。"
    rm -rf "$tmp"
    return 1
  fi

  if [ "$DIST_OS" = win ]; then
    if command -v unzip >/dev/null 2>&1; then
      unzip -q -o "$tmp/$file" -d "$tmp" || {
        rm -rf "$tmp"
        say "  解压失败"
        return 1
      }
    elif command -v powershell.exe >/dev/null 2>&1; then
      local wfile wdest
      wfile="$(cygpath -w "$tmp/$file" 2>/dev/null || printf '%s' "$tmp/$file")"
      wdest="$(cygpath -w "$tmp" 2>/dev/null || printf '%s' "$tmp")"
      powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \
        "Expand-Archive -LiteralPath \"$wfile\" -DestinationPath \"$wdest\" -Force" || {
        rm -rf "$tmp"
        say "  解压失败"
        return 1
      }
    else
      rm -rf "$tmp"
      say "  需要 unzip 或 PowerShell 才能解压 zip，请手动安装 Node.js。"
      return 1
    fi
  else
    tar -xzf "$tmp/$file" -C "$tmp" || {
      rm -rf "$tmp"
      say "  解压失败"
      return 1
    }
  fi

  src="$(find "$tmp" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -z "$src" ]; then
    rm -rf "$tmp"
    say "  解压后没有找到 Node 目录"
    return 1
  fi
  if ! node_home_replaceable; then
    rm -rf "$tmp"
    say "  $NODE_HOME 未通过安全校验（不像自动安装的 Node 目录），为安全起见不覆盖。"
    say "  请换个目录：CODECAMP_NODE_HOME=/新路径"
    return 1
  fi
  # 删除前再校验一次路径：避免 NODE_HOME 被环境变量指到 / 或 $HOME 时误删
  if [ -d "$NODE_HOME" ] && [ -n "$(ls -A "$NODE_HOME" 2>/dev/null)" ]; then
    if ! validate_node_home_removal "$NODE_HOME" "自动安装的 Node 目录"; then
      rm -rf "$tmp"
      say "  为安全起见不删除 $NODE_HOME，已中止。请手动清理后重试。"
      return 1
    fi
    rm -rf -- "$NODE_HOME"
  elif [ -d "$NODE_HOME" ]; then
    rmdir -- "$NODE_HOME" 2>/dev/null || true
  fi
  mkdir -p "$NODE_HOME"
  cp -R "$src"/. "$NODE_HOME"/
  chmod +x "$NODE_HOME/bin/node" 2>/dev/null || true
  rm -rf "$tmp"

  local bin v
  bin="$(private_node_bin || true)"
  v="$(node_version_of "$bin")"
  if ! version_ok "$v"; then
    say "  安装后自检没通过（检测到 v${v:-未知}），请手动安装 Node.js。"
    return 1
  fi
  say "  [ok] Node.js v$v 已就绪：$bin"
  say "  以后想在任意终端直接敲 node，可把它加进 PATH："
  if [ "$DIST_OS" = win ]; then
    local whome
    whome="$(cygpath -w "$NODE_HOME" 2>/dev/null || printf '%s' "$NODE_HOME")"
    say "      setx PATH \"$whome;%PATH%\""
  else
    say "      echo 'export PATH=\"$NODE_HOME/bin:\$PATH\"' >> ~/.bashrc"
  fi
  return 0
}

NODE_BIN=""
OLD_NODE_VER=""

resolve_node() {
  local cand v
  if cand="$(command -v node 2>/dev/null)"; then
    v="$(node_version_of "$cand")"
    if version_ok "$v"; then
      NODE_BIN="$cand"
      return 0
    fi
    OLD_NODE_VER="${v:-未知版本}"
  fi
  if cand="$(private_node_bin)"; then
    v="$(node_version_of "$cand")"
    if version_ok "$v"; then
      NODE_BIN="$cand"
      return 0
    fi
    OLD_NODE_VER="${v:-未知版本}"
  fi
  return 1
}

ensure_node() {
  if resolve_node; then
    say "  Node.js v$(node_version_of "$NODE_BIN")（$NODE_BIN）"
    return 0
  fi

  say ""
  if [ -n "$OLD_NODE_VER" ]; then
    say "检测到 Node.js v${OLD_NODE_VER}，CodeCamp 需要 ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR} 或更高。"
  else
    say "没有检测到 Node.js，CodeCamp 需要 ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR} 或更高（用内置 node:sqlite）。"
  fi

  if [ "$NO_INSTALL" = 1 ]; then
    say ""
    say "已按 --no-install 跳过自动安装。手动安装方式："
    say "  - 官方安装包：https://nodejs.org/zh-cn/download"
    say "  - macOS / Linux：brew install node@22  或  nvm install 22"
    exit 1
  fi

  if ! confirm "现在自动下载安装一份 Node.js？（只装在 $NODE_HOME，不动系统已有版本）"; then
    say ""
    say "已取消。手动装好后重新运行 ./install.sh 即可：https://nodejs.org/zh-cn/download"
    exit 1
  fi

  if ! install_node; then
    say ""
    say "自动安装没有成功。可以手动安装 Node.js 22 后重试：https://nodejs.org/zh-cn/download"
    exit 1
  fi

  NODE_BIN="$(private_node_bin)"
  export PATH="$(dirname "$NODE_BIN"):$PATH"
  say "  后续命令将使用 $NODE_BIN"
}

say "CodeCamp 运行环境检查"
say "----------------------------------------"
ensure_node

# 不带命令时默认进菜单（终端里直接运行）或 install（curl | bash、带参数、CI）
HAS_CMD=0
for a in ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}; do
  case "$a" in
    menu | install | update | repair | uninstall | start | stop | restart | status | logs | passwd | service | help)
      HAS_CMD=1
      break
      ;;
  esac
done
if [ "$HAS_CMD" = 0 ]; then
  if [ "$BARE_MENU" = 1 ]; then
    PASS_ARGS=("menu" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"})
    WANTS_MENU=1
  else
    PASS_ARGS=("install" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"})
  fi
fi

# setup.js：优先使用安装目录里已有的那一份，绝不用远端文件覆盖本地。
# 只有安装目录里缺失（极老的压缩包 / 目录不完整）时才下载到临时文件；
# 下载后打印 sha256 供核对，设置了 CODECAMP_SETUP_SHA256 时校验不通过直接中止。
# 函数名沿用 refresh_setup_js，但语义已改：不再下载并覆盖本地 scripts/setup.js，
# 只解析最终要执行的脚本路径（本地优先，缺失时才下载到临时文件）。
SETUP_JS=""
refresh_setup_js() {
  local slug raw tmp tmpd pkg url keep
  if [ -f "$ROOT/scripts/setup.js" ]; then
    SETUP_JS="$ROOT/scripts/setup.js"
    say "使用安装目录里的 scripts/setup.js（不会用远端文件覆盖）"
    if ! grep -q "function cmdUpdate" "$SETUP_JS" 2>/dev/null; then
      say "  [注意] 这份 setup.js 版本较旧（没有 update 命令），建议重新下载完整源码包覆盖安装目录。"
    fi
    return 0
  fi

  say "安装目录里没有 scripts/setup.js，尝试下载到临时文件…"
  if ! can_download; then
    say "  没有 curl / wget，无法下载。请重新下载完整源码包后重试。"
    return 1
  fi
  slug="${REPO_URL#https://github.com/}"
  slug="${slug%.git}"
  slug="${slug%/}"
  tmp="$(mktemp "$(tmpdir)/cc-setup.XXXXXX")" || return 1
  for raw in \
    "https://raw.githubusercontent.com/$slug/$REPO_BRANCH/scripts/setup.js" \
    "https://fastly.jsdelivr.net/gh/$slug@$REPO_BRANCH/scripts/setup.js" \
    "https://cdn.jsdelivr.net/gh/$slug@$REPO_BRANCH/scripts/setup.js"; do
    if download "$raw" "$tmp" 2>/dev/null && grep -q "function cmdUpdate" "$tmp"; then
      if ! verify_setup_sha256 "$tmp"; then
        rm -f "$tmp"
        exit 1
      fi
      SETUP_JS="$tmp"
      say "  已下载 scripts/setup.js 到临时文件（不改动安装目录）"
      return 0
    fi
  done
  rm -f "$tmp"

  # 镜像拿不到单文件（大仓库会被 jsDelivr 拒绝）就下源码包，只取 scripts/setup.js
  tmpd="$(mktemp -d "$(tmpdir)/cc-setupzip.XXXXXX")" || return 1
  url="${CODECAMP_TARBALL:-https://codeload.github.com/$slug/tar.gz/refs/heads/$REPO_BRANCH}"
  if download "$url" "$tmpd/src.tar.gz" 2>/dev/null && tar -xzf "$tmpd/src.tar.gz" -C "$tmpd" 2>/dev/null; then
    pkg="$(find "$tmpd" -mindepth 3 -maxdepth 3 -path '*/scripts/setup.js' | head -n 1)"
    if [ -n "$pkg" ] && grep -q "function cmdUpdate" "$pkg"; then
      keep="$(mktemp "$(tmpdir)/cc-setup.XXXXXX")" || keep=""
      if [ -n "$keep" ] && cp -f "$pkg" "$keep" 2>/dev/null; then
        rm -rf "$tmpd"
        if ! verify_setup_sha256 "$keep"; then
          rm -f "$keep"
          exit 1
        fi
        SETUP_JS="$keep"
        say "  已从源码包取出 scripts/setup.js（临时文件，不改动安装目录）"
        return 0
      fi
    fi
  fi
  rm -rf "$tmpd"
  return 1
}

# 已有 .git 的目录不在这里直接 git pull（会踩到正在运行的实例），
# 交给 setup.js update：停服 → 备份数据库 → 拉代码 → 重启。
run_deferred_update() {
  [ "${NEED_UPDATE:-0}" = 1 ] || return 0
  say ""
  say "检测到已有安装目录，先执行更新流程（停服 → 备份数据库 → 拉代码 → 重启）…"
  if "$NODE_BIN" "$SETUP_JS" update; then
    say "  更新流程结束。"
  else
    say "  更新没有成功，继续用当前代码启动。"
    say "  也可以稍后手动执行：$NODE_BIN $SETUP_JS update"
  fi
  return 0
}

say "安装目录：$ROOT"
if ! refresh_setup_js; then
  say ""
  say "无法准备 scripts/setup.js，安装无法继续。请重新下载完整源码包后重试。"
  exit 1
fi

run_deferred_update

# 走 update 时由 setup.js 自己补齐 / 校验代码，这里不拦
if [ ! -f "$ROOT/server.js" ] && [ "$WANTS_UPDATE" != 1 ]; then
  say "安装目录不完整（缺少 server.js）：$ROOT"
  exit 1
fi

# 极老的安装（且没有 menu 命令）时，别把用户卡在「未知命令」上，退回默认安装流程
if [ "$WANTS_MENU" = 1 ] && ! grep -q "function cmdMenu" "$SETUP_JS" 2>/dev/null; then
  say ""
  say "当前这份安装脚本还不支持菜单，先升级一次就能用：./install.sh update"
  say "本次按默认流程继续安装 / 启动。"
  _rest=()
  for a in ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}; do
    [ "$a" = "menu" ] && continue
    _rest+=("$a")
  done
  PASS_ARGS=("install" ${_rest[@]+"${_rest[@]}"})
fi

exec "$NODE_BIN" "$SETUP_JS" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}
