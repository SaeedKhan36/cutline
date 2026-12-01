# Cutline

Cutline is an offline desktop editor with two operations. **Cut** keeps a selected range or removes it from a single video. **Merge** joins two or more videos in playback order. Both export an MP4 to a folder or mounted USB drive you select in the system Save dialog.

## Download

| Platform | Installer |
|---|---|
| **Windows** (64-bit) | [Cutline-1.0.1-windows-x64-setup.exe](https://github.com/SaeedKhan36/cutline/releases/latest/download/Cutline-1.0.1-windows-x64-setup.exe) |
| **Mac** (Apple Silicon: M1/M2/M3/M4) | [Cutline-1.0.1-mac-arm64.dmg](https://github.com/SaeedKhan36/cutline/releases/latest/download/Cutline-1.0.1-mac-arm64.dmg) |
| **Mac** (Intel) | [Cutline-1.0.1-mac-x64.dmg](https://github.com/SaeedKhan36/cutline/releases/latest/download/Cutline-1.0.1-mac-x64.dmg) |

All versions are on the [Releases page](https://github.com/SaeedKhan36/cutline/releases).

The installers are not code-signed yet. On Windows, if you see "Windows protected your PC", click **More info** and then **Run anyway**. On a Mac, right-click Cutline in Applications and choose **Open** the first time.

## Using the app

- In **Cut**, open or drop a video. Drag either end of the range, type a point in seconds, or set it from the playhead. **Fast** copies compatible video and can move the cut to a nearby keyframe. **Precise** re-encodes the video.
- In **Merge**, add videos and drag the rows or use the arrow buttons. Matching clips can be copied directly. Mixed clips are normalized to the first clip's aspect ratio and size up to 1920 pixels on the longest side, at 30 frames per second. If some clips contain audio, silent clips receive a silent audio track.
- Choose **Export MP4** and select Desktop, another folder, or a mounted drive. You can cancel during export. FAT32 limits individual files to about 4 GB.

## Build and test

Install Node.js 22.12 or newer and run `npm ci`. The supplied media binaries are placed in `media-bin/<platform>-<arch>`. Development can also use FFmpeg 8.1 with x264 and zscale plus FFprobe on PATH.

```sh
npm run dev
npm test
```

The test suite drives Electron using Playwright and decodes its MP4 exports with FFmpeg. The test harness supplies file selections through Electron's dialog API. On macOS it also mounts disposable FAT32 and exFAT disk images.

To rebuild the standalone media tools from their pinned sources on macOS, install Xcode Command Line Tools, NASM, pkgconf, Autoconf, Automake and Libtool. The Windows cross-build also uses MinGW-w64.

```sh
npm run media:build -- darwin-arm64
npm run media:build -- darwin-x64
npm run media:build -- win32-x64
```

Package after tests pass. macOS expects both architecture-specific media builds. The separate disk images run on macOS 13 or newer, subject to Electron's system requirements. The Windows installer targets x64.

```sh
npm run package:mac
npm run package:win
```

Electron Builder reads configured macOS and Windows signing identities. For local macOS packaging without a Developer ID, use `npx electron-builder --mac --arm64 --x64 -c.mac.identity=- -c.mac.hardenedRuntime=false` after `npm run build`. Public distribution requires a Developer ID signature and Apple notarization, plus Authenticode signing for the Windows installer.
