#!/bin/sh
# dsh-wb-gateway 一键安装：把插件装进 DSH profile（默认 ~/.dsh/profiles/web）
# 用法：sh scripts/install.sh [profile目录]
# 也可用环境变量 DSH_PROFILE_DIR 指定 profile 目录。脚本可重复运行（幂等）。
set -eu

PLUGIN_NAME="dsh-wb-gateway"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PLUGIN_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
PROFILE_DIR="${1:-${DSH_PROFILE_DIR:-$HOME/.dsh/profiles/web}}"
PKG="$PROFILE_DIR/package.json"
LINK_PATH="$PROFILE_DIR/node_modules/$PLUGIN_NAME"

echo "插件目录：$PLUGIN_DIR"
echo "Profile 目录：$PROFILE_DIR"

if [ ! -f "$PLUGIN_DIR/package.json" ]; then
  echo "错误：$PLUGIN_DIR 下没有 package.json，请在仓库目录里运行本脚本。" >&2
  exit 1
fi
if [ ! -f "$PKG" ]; then
  echo "错误：找不到 $PKG" >&2
  echo "请确认 DSH 已初始化该 profile，或用参数/环境变量指定正确目录：" >&2
  echo "  sh scripts/install.sh /path/to/profile" >&2
  echo "  DSH_PROFILE_DIR=/path/to/profile sh scripts/install.sh" >&2
  exit 1
fi

mkdir -p "$PROFILE_DIR/node_modules"
if [ -L "$LINK_PATH" ] || [ -e "$LINK_PATH" ]; then
  if [ -L "$LINK_PATH" ] && [ "$(readlink "$LINK_PATH")" = "$PLUGIN_DIR" ]; then
    echo "软链已存在且指向正确，跳过。"
  else
    rm -rf "$LINK_PATH"
    ln -s "$PLUGIN_DIR" "$LINK_PATH"
    echo "已更新软链：$LINK_PATH -> $PLUGIN_DIR"
  fi
else
  ln -s "$PLUGIN_DIR" "$LINK_PATH"
  echo "已创建软链：$LINK_PATH -> $PLUGIN_DIR"
fi

# 幂等地修改 profile 的 package.json：bundles 加插件名、dependencies 加 link: 指向
# 优先用 node（DSH 环境必有），没有 node 时退回 python3。
if command -v node >/dev/null 2>&1; then
  PLUGIN_NAME="$PLUGIN_NAME" PLUGIN_DIR="$PLUGIN_DIR" PKG="$PKG" node <<'NODE'
const fs = require('fs');
const { PLUGIN_NAME, PLUGIN_DIR, PKG } = process.env;
const raw = fs.readFileSync(PKG, 'utf8');
const data = JSON.parse(raw);
data.dsh = data.dsh || {};
data.dsh.profile = data.dsh.profile || {};
const bundles = Array.isArray(data.dsh.profile.bundles) ? data.dsh.profile.bundles : [];
data.dependencies = data.dependencies || {};
const wantDep = 'link:' + PLUGIN_DIR;
let changed = false;
if (!bundles.includes(PLUGIN_NAME)) { bundles.push(PLUGIN_NAME); changed = true; }
data.dsh.profile.bundles = bundles;
if (data.dependencies[PLUGIN_NAME] !== wantDep) {
  data.dependencies[PLUGIN_NAME] = wantDep;
  changed = true;
}
if (!changed) {
  console.log('package.json 已包含所需条目，无需修改。');
} else {
  fs.copyFileSync(PKG, PKG + '.bak');
  fs.writeFileSync(PKG, JSON.stringify(data, null, 2) + '\n');
  console.log('已更新 ' + PKG + '（原文件备份为 package.json.bak）');
}
NODE
elif command -v python3 >/dev/null 2>&1; then
  PLUGIN_NAME="$PLUGIN_NAME" PLUGIN_DIR="$PLUGIN_DIR" PKG="$PKG" python3 <<'PY'
import json, os, shutil
name = os.environ['PLUGIN_NAME']; pdir = os.environ['PLUGIN_DIR']; pkg = os.environ['PKG']
with open(pkg, encoding='utf-8') as f:
    data = json.load(f)
profile = data.setdefault('dsh', {}).setdefault('profile', {})
bundles = profile.get('bundles') or []
deps = data.setdefault('dependencies', {})
want = 'link:' + pdir
changed = False
if name not in bundles:
    bundles.append(name); changed = True
profile['bundles'] = bundles
if deps.get(name) != want:
    deps[name] = want; changed = True
if not changed:
    print('package.json 已包含所需条目，无需修改。')
else:
    shutil.copyfile(pkg, pkg + '.bak')
    with open(pkg, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write('\n')
    print('已更新 ' + pkg + '（原文件备份为 package.json.bak）')
PY
else
  echo "错误：需要 node 或 python3 来修改 package.json，两者都没找到。" >&2
  exit 1
fi

echo ""
echo "安装完成。下一步："
echo "  1. 重启 DSH 宿主（dsh-go 里重启引擎，或桌面端重启 DSH）。"
echo "  2. 验证：plugin_manager list_plugins 应出现 include:llm-wb-gateway，enabled: true。"
echo "  3. 打开 http://127.0.0.1:7864/panel 登录 WorkBuddy 账号即可使用。"
