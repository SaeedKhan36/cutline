#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")/.."
root="$PWD"
cache="$root/.toolchain"
ffver=8.1.2
x264rev=0480cb05fa188d37ae87e8f4fd8f1aea3711f7ee
ffhash=464beb5e7bf0c311e68b45ae2f04e9cc2af88851abb4082231742a74d97b524c
zver=3.0.6
zhash=be89390f13a5c9b2388ce0f44a5e89364a20c1c57ce46d382b1fcc3967057577
xhash=d0967a1348c85dfde363bb52610403be898171493100561efa0dd05d5fd1ae50
target="${1:-}"
jobs="${JOBS:-8}"

case "$target" in
  darwin-arm64|darwin-x64) ;;
  win32-x64) command -v x86_64-w64-mingw32-gcc >/dev/null ;;
  *) echo "Usage: npm run media:build -- {darwin-arm64|darwin-x64|win32-x64}" >&2; exit 2 ;;
esac

mkdir -p "$cache/downloads" "$root/media-bin/$target"
download() {
  local archive="$cache/downloads/$1"
  if [[ ! -f "$archive" ]]; then
    local partial
    partial=$(mktemp "$archive.XXXXXX")
    curl -fsSL --retry 3 "$2" -o "$partial"
    printf '%s  %s\n' "$3" "$partial" | shasum -a 256 -c -
    mv -f "$partial" "$archive"
  fi
  printf '%s  %s\n' "$3" "$archive" | shasum -a 256 -c -
}

download "ffmpeg-$ffver.tar.xz" "https://ffmpeg.org/releases/ffmpeg-$ffver.tar.xz" "$ffhash"
download "x264-$x264rev.tar.gz" "https://codeload.github.com/mirror/x264/tar.gz/$x264rev" "$xhash"
download "zimg-$zver.tar.gz" "https://codeload.github.com/sekrit-twc/zimg/tar.gz/refs/tags/release-$zver" "$zhash"
work=$(mktemp -d "$cache/$target.XXXXXX")
echo "Building FFmpeg and x264 in $work"
mkdir -p "$work/x264" "$work/ffmpeg" "$work/zimg"
tar -xf "$cache/downloads/x264-$x264rev.tar.gz" --strip-components=1 -C "$work/x264"
tar -xf "$cache/downloads/ffmpeg-$ffver.tar.xz" --strip-components=1 -C "$work/ffmpeg"
tar -xf "$cache/downloads/zimg-$zver.tar.gz" --strip-components=1 -C "$work/zimg"
prefix="$work/local"

xopts=()
fopts=()
cc=clang
cxx=clang++
zflags=
zhost=
zld=
ext=
if [[ "$target" == win32-x64 ]]; then
  cc=x86_64-w64-mingw32-gcc
  cxx=x86_64-w64-mingw32-g++
  zhost=x86_64-w64-mingw32
  zld=-lstdc++
  xopts+=(--host=x86_64-w64-mingw32 --cross-prefix=x86_64-w64-mingw32-)
  fopts+=(--target-os=mingw32 --arch=x86_64 --enable-cross-compile --cross-prefix=x86_64-w64-mingw32- --extra-ldflags=-static)
  ext=.exe
else
  arch=x86_64
  [[ "$target" != darwin-arm64 ]] || arch=arm64
  export MACOSX_DEPLOYMENT_TARGET=12.0
  zhost="$arch-apple-darwin"
  zflags="-arch $arch"
  zld=-lc++
  xopts+=(--host="$arch-apple-darwin" --extra-cflags="-arch $arch" --extra-ldflags="-arch $arch")
  fopts+=(--target-os=darwin --arch="$arch" --extra-cflags="-arch $arch" --extra-ldflags="-arch $arch")
  if [[ $(uname -m) != "$arch" ]]; then fopts+=(--enable-cross-compile); fi
fi

(
  cd "$work/x264"
  CC="$cc" ./configure --prefix="$prefix" --enable-static --enable-pic --disable-cli --disable-opencl "${xopts[@]}"
  make -j "$jobs" > "$work/x264.log" 2>&1 || { tail -80 "$work/x264.log"; exit 1; }
  make install-lib-static
)

(
  cd "$work/zimg"
  autoreconf -fi
  CC="$cc" CXX="$cxx" CFLAGS="$zflags" CXXFLAGS="$zflags" LDFLAGS="$zflags" \
    ./configure --prefix="$prefix" --host="$zhost" --disable-shared --enable-static
  make -j "$jobs" > "$work/zimg.log" 2>&1 || { tail -80 "$work/zimg.log"; exit 1; }
  make install > "$work/zimg-install.log" 2>&1
)

(
  cd "$work/ffmpeg"
  PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig" ./configure \
    --prefix="$prefix" --cc="$cc" --pkg-config="$(command -v pkg-config)" --pkg-config-flags=--static --extra-libs="$zld" \
    --disable-autodetect --disable-network --disable-doc --disable-debug \
    --disable-ffplay --enable-gpl --enable-libx264 --enable-libzimg \
    --disable-devices --enable-indev=lavfi --disable-protocols --enable-protocol=file,pipe \
    --disable-encoders --enable-encoder=libx264,aac,pcm_s16le,rawvideo,wrapped_avframe,mjpeg,mpeg4,ffv1 \
    --disable-muxers --enable-muxer=mov,mp4,matroska,nut,null,rawvideo,image2,image2pipe,wav "${fopts[@]}" ||
    { tail -100 ffbuild/config.log; exit 1; }
  make -j "$jobs" > "$work/ffmpeg.log" 2>&1 || { tail -100 "$work/ffmpeg.log"; exit 1; }
  install -m 755 "ffmpeg$ext" "ffprobe$ext" "$root/media-bin/$target/"
  cp COPYING.GPLv2 "$root/media-bin/$target/FFmpeg-COPYING.txt"
)
cp "$work/x264/COPYING" "$root/media-bin/$target/x264-COPYING.txt"
cp "$work/zimg/COPYING" "$root/media-bin/$target/zimg-COPYING.txt"
