#!/usr/bin/env bash
# ===================================================================
#  SMS Viewer · 安卓模块打包脚本
#
#  把 module/ 目录打成可被 Magisk / KernelSU 安装的 zip。
#
#  用法:
#    ./build-module.sh              # 生成 sms-viewer-v<版本>.zip
#    ./build-module.sh --out a.zip  # 指定输出文件名
# ===================================================================
set -euo pipefail

cd "$(dirname "$0")"

MODULE_DIR="module"
OUT=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

if [[ ! -d "$MODULE_DIR" ]]; then
  echo "错误：未找到 $MODULE_DIR 目录" >&2
  exit 1
fi

# 从 module.prop 读取版本号
VERSION=$(grep -E '^version=' "$MODULE_DIR/module.prop" | head -1 | cut -d= -f2 | tr -d '\r')
[[ -z "$VERSION" ]] && VERSION="v0.0.0"

if [[ -z "$OUT" ]]; then
  OUT="sms-viewer-${VERSION}.zip"
fi

echo "==> 打包模块 ${VERSION}"
rm -f "$OUT"

# zip 结构要求：模块文件位于压缩包根目录
# 排除 README.md —— 它是仓库文档而非模块运行所需，
# 排除后可保证「文档改动不影响产物 sha256」。
( cd "$MODULE_DIR" && zip -r "../$OUT" . \
    -x '*.DS_Store' -x '.git*' -x 'README.md' > /dev/null )

SIZE=$(du -h "$OUT" | cut -f1)
echo "==> 已生成: $OUT ($SIZE)"

# 打印内容清单与校验和
echo ""
echo "内容清单:"
unzip -l "$OUT" | sed -n '4,$p' | head -20
echo ""
echo "sha256:"
sha256sum "$OUT" | cut -d' ' -f1
echo ""
echo "提示：将该文件作为 GitHub Release 资产上传即可。"
