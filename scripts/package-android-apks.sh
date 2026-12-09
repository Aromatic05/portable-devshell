#!/usr/bin/env bash
set -euo pipefail

build_type=${1:?usage: package-android-apks.sh debug\|release output-directory}
output_dir=${2:?output-directory is required}
case "$build_type" in
    debug|release) ;;
    *) printf 'Unsupported Android build type: %s\n' "$build_type" >&2; exit 1 ;;
esac

for arch in arm64 x64; do
    case "$arch" in
        arm64) abi=arm64-v8a ;;
        x64) abi=x86_64 ;;
    esac
    apk="android/app/build/outputs/apk/$arch/$build_type/app-$arch-$build_type.apk"
    listing=$(unzip -Z1 "$apk")
    actual_abis=$(awk -F/ '$1 == "lib" && $3 ~ /\.so$/ { print $2 }' <<< "$listing" | sort -u)
    if [[ "$actual_abis" != "$abi" ]]; then
        printf 'Unexpected APK ABIs for %s: expected %s, got %s\n' "$apk" "$abi" "$actual_abis" >&2
        exit 1
    fi
    for lib in libdevshell_container.so libdevshell_worker_linux.so libdevshell_worker_android.so libproot.so; do
        grep -Fxq "lib/$abi/$lib" <<< "$listing" || { printf 'Missing %s in %s\n' "$lib" "$apk" >&2; exit 1; }
    done
    size=$(wc -c < "$apk")
    limit=$((46 * 1024 * 1024))
    if [[ "$build_type" == release ]]; then limit=$((26 * 1024 * 1024)); fi
    if (( size > limit )); then
        printf 'APK exceeds size limit: %s is %s bytes (limit %s)\n' "$apk" "$size" "$limit" >&2
        exit 1
    fi
    printf 'Verified %s: %s (%s bytes)\n' "$apk" "$abi" "$size"
done

mkdir -p "$output_dir"
for arch in arm64 x64; do
    name="portable-devshell-android-$arch.apk"
    if [[ "$build_type" == debug ]]; then name="portable-devshell-android-$arch-debug.apk"; fi
    cp "android/app/build/outputs/apk/$arch/$build_type/app-$arch-$build_type.apk" "$output_dir/$name"
    (cd "$output_dir" && sha256sum "$name" > "$name.sha256")
done
