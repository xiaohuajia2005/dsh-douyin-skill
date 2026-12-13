#!/bin/sh
# git-setup.sh —— 一次设置，让当前克隆的仓库直接可用
#
# 只改本仓库的 .git/config，不动全局配置；配置本身不在版本库里，换机器重跑即可。
# 可重复执行，结果幂等。
#
# 解决三件事：
#   1. Windows 下 schannel 的证书吊销检查会让 push/fetch 偶发卡住或报
#      "schannel: failed to receive handshake" → 固定 http.sslBackend=openssl
#   2. GitHub 的代理走向：默认跟随你已设的全局 http.proxy，可显式改成直连或指定代理
#   3. 本机备份裸库 → 存在则登记 remote "local"，便于双写备份
#
# 注意：本脚本作用于已存在的仓库。首次 clone 在 schannel 下可能直接报
#   CRYPT_E_REVOCATION_OFFLINE，用这条命令克隆即可（配置在 clone 之后才生效）：
#   git -c http.sslBackend=openssl clone <url>
#
# 用法：
#   sh git-setup.sh                           # 跟随全局代理（无全局代理则直连）
#   DSH_GIT_PROXY=direct sh git-setup.sh      # 强制直连，压过全局代理
#   DSH_GIT_PROXY=http://127.0.0.1:7897 sh git-setup.sh   # 只让 github.com 走这个代理
#   DSH_LOCAL_MIRROR=/path/to/bare.git sh git-setup.sh    # 指定备份裸库位置

set -eu

cd "$(dirname "$0")"

if ! command -v git >/dev/null 2>&1; then
  echo "! 找不到 git，请先安装 Git。" >&2
  exit 1
fi

if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "! 当前目录不是 git 仓库：$(pwd)" >&2
  echo "  源码压缩包解压出来的目录请先 git init 并添加远端，或直接 git clone。" >&2
  exit 1
fi

ROOT=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
cd "$ROOT"
echo "== 仓库：$ROOT"

# --- 1. SSL 后端 -------------------------------------------------------------
case "$(uname -s 2>/dev/null || echo unknown)" in
  MINGW* | MSYS* | CYGWIN*)
    if git config --local http.sslBackend openssl 2>/dev/null; then
      echo "OK  http.sslBackend = openssl（绕开 schannel 吊销检查）"
    else
      echo "!   这台机器的 git 不支持 http.sslBackend（需 >= 2.14），已跳过"
    fi
    ;;
  *)
    echo "-   非 Windows，保留默认 SSL 后端"
    ;;
esac

# --- 2. GitHub 代理策略 ------------------------------------------------------
# 未设置：跟随全局 http.proxy（全局没有代理就是直连）——新克隆最不容易翻车
# direct：强制直连，写空值压过全局代理
# <url>：只让 github.com 走该代理
GITHUB_PROXY=${DSH_GIT_PROXY-__unset__}
if [ "$GITHUB_PROXY" = "__unset__" ]; then
  GLOBAL_PROXY=$(git config --global --get http.proxy 2>/dev/null || true)
  if [ -n "$GLOBAL_PROXY" ]; then
    git config --local --unset-all "http.https://github.com/.proxy" 2>/dev/null || true
    echo "OK  https://github.com/ 跟随全局代理 $GLOBAL_PROXY"
  else
    git config --local --replace-all "http.https://github.com/.proxy" ""
    echo "OK  https://github.com/ 直连（全局未设 http.proxy）"
  fi
elif [ "$GITHUB_PROXY" = "direct" ]; then
  git config --local --replace-all "http.https://github.com/.proxy" ""
  echo "OK  https://github.com/ 强制直连（已压过全局代理）"
else
  git config --local --replace-all "http.https://github.com/.proxy" "$GITHUB_PROXY"
  echo "OK  https://github.com/ 走代理 $GITHUB_PROXY"
fi

# --- 3. 本地备份裸库 ---------------------------------------------------------
MIRROR=${DSH_LOCAL_MIRROR:-$HOME/.dsh/plugin-backups/dsh-douyin-skill.git}
if [ -d "$MIRROR" ]; then
  if git remote get-url local >/dev/null 2>&1; then
    git remote set-url local "$MIRROR"
  else
    git remote add local "$MIRROR"
  fi
  echo "OK  remote local -> $MIRROR"
else
  echo "-   跳过 remote local：$MIRROR 不存在（本机未建备份裸库）"
  echo "    建法：git clone --bare <origin-url> \"$MIRROR\""
fi

# --- 4. 连通性校验（只提示，不阻塞配置） --------------------------------------
if git remote get-url origin >/dev/null 2>&1; then
  if GIT_TERMINAL_PROMPT=0 git ls-remote --heads origin refs/heads/main >/dev/null 2>&1; then
    echo "OK  origin 连通"
  else
    echo "!   连不上 origin（不影响本地提交与 remote local）"
    echo "    这条网络必须走代理时：DSH_GIT_PROXY=http://127.0.0.1:7897 sh git-setup.sh"
  fi
fi

# --- 回显 --------------------------------------------------------------------
echo
echo "== 当前生效的 http.* / remote.*"
git config --local --get-regexp '^(http\.|remote\.)' | sed 's/^/   /' || true

echo
echo "完成。之后 git push origin main 与 git push local main 都按上面配置走。"
