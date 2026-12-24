#!/bin/sh
# iOS 真机发布包：App Store 签名 IPA；显式 TESTFLIGHT_UPLOAD=1 时通过 nsh publish 上传 TestFlight。
# 必需：IOS_SIGNING_IDENTITY（Apple Distribution / iPhone Distribution）、IOS_PROVISIONING_PROFILE（App Store .mobileprovision 路径）
# 可选：IOS_BUILD_NUMBER（递增 build）、TESTFLIGHT_UPLOAD=1、IOS_BETA_GROUP（TestFlight 测试组）
# 上传凭据（nsh 官方支持）：NSH_APP_STORE_ISSUER_ID、NSH_APP_STORE_KEY_ID、NSH_APP_STORE_PRIVATE_KEY（.p8 路径）
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${RELEASE_OUT_DIR:-$ROOT/dist-release/ios}"

if [ -z "${IOS_SIGNING_IDENTITY:-}" ] || [ -z "${IOS_PROVISIONING_PROFILE:-}" ]; then
  echo "缺少 IOS_SIGNING_IDENTITY 或 IOS_PROVISIONING_PROFILE（.mobileprovision 路径）。" >&2
  echo "模拟器调试不需要这些：npm run package:ios-simulator 即可。" >&2
  exit 1
fi
if [ ! -f "$IOS_PROVISIONING_PROFILE" ]; then
  echo "找不到描述文件：$IOS_PROVISIONING_PROFILE" >&2
  exit 1
fi

mkdir -p "$OUT"
BUILD_FLAGS=""
if [ -n "${IOS_BUILD_NUMBER:-}" ]; then
  case "$IOS_BUILD_NUMBER" in *[!0-9]*) echo "IOS_BUILD_NUMBER 必须是数字" >&2; exit 2 ;; esac
  BUILD_FLAGS="--build $IOS_BUILD_NUMBER"
fi

echo "==> nsh 构建并签名 iOS 设备 IPA"
(cd "$ROOT/client" && nsh package --target ios --sign "$IOS_SIGNING_IDENTITY" --profile "$IOS_PROVISIONING_PROFILE" --out "$OUT" $BUILD_FLAGS "$@")

IPA="$(find "$OUT" -maxdepth 3 -name '*.ipa' -print | head -n 1)"
if [ -z "$IPA" ] || [ ! -f "$IPA" ]; then
  echo "未生成 .ipa 产物，请检查上方 nsh 输出" >&2
  exit 1
fi
echo "✓ IPA 已生成：$IPA"

if [ "${TESTFLIGHT_UPLOAD:-0}" = "1" ]; then
  if [ -z "${NSH_APP_STORE_ISSUER_ID:-}" ] || [ -z "${NSH_APP_STORE_KEY_ID:-}" ]; then
    echo "上传 TestFlight 需设置 NSH_APP_STORE_ISSUER_ID 与 NSH_APP_STORE_KEY_ID（及可选 NSH_APP_STORE_PRIVATE_KEY）。" >&2
    exit 1
  fi
  echo "==> 上传 TestFlight（仅 TestFlight 阶段，不自动提交 App Review）"
  if [ -n "${IOS_BETA_GROUP:-}" ]; then
    nsh publish ios "$IPA" --testflight-only --beta-group "$IOS_BETA_GROUP"
  else
    nsh publish ios "$IPA" --testflight-only
  fi
  echo "✓ 已上传 TestFlight 并进入 Apple 处理队列"
else
  echo "未开启上传（TESTFLIGHT_UPLOAD 未设为 1）。准备好 App Store Connect API Key 后可执行："
  echo "  TESTFLIGHT_UPLOAD=1 NSH_APP_STORE_ISSUER_ID=... NSH_APP_STORE_KEY_ID=... nsh publish ios \"$IPA\" --testflight-only"
fi
