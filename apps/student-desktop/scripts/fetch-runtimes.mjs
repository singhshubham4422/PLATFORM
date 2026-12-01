#!/usr/bin/env node
// Downloads portable Python, Java (JDK slimmed with jlink) and C/C++ (Zig's bundled clang)
// for the machine running this script, verifies their SHA-256, and lays them out in
// src-tauri/runtimes/ with manifest.json. `tauri build` ships that folder in the installer, so
// students run code without installing any compiler. Run it on each target OS (CI does this).
//
//   node scripts/fetch-runtimes.mjs [--clean]
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { cp, lstat, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const PYTHON = { version: '3.12.7', release: '20241016' };
const ZIG = { version: '0.13.0' };
const JAVA = { feature: 21, version: '21.0.13', tag: 'jdk-21.0.13.1%2B2' };

// Pinned runtime archives and SHA-256 checksums per target for reproducible builds.
const PINNED_RUNTIMES = {
  'windows-x86_64': {
    python: {
      url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.12.7%2B20241016-x86_64-pc-windows-msvc-install_only_stripped.tar.gz',
      sha256: 'fa8ac308a7cd1774d599ad9a29f1e374fbdc11453b12a8c50cc4afdb5c4bfd1a',
    },
    zig: {
      url: 'https://ziglang.org/download/0.13.0/zig-windows-x86_64-0.13.0.zip',
      sha256: 'd859994725ef9402381e557c60bb57497215682e355204d754ee3df75ee3c158',
    },
    java: {
      url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_windows_hotspot_21.0.13.1_2.zip',
      sha256: 'bbebea1469996b276683c9299c227b294f85c847039c82633218186a4ad4fbf2',
    },
  },
  'macos-aarch64': {
    python: {
      url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.12.7%2B20241016-aarch64-apple-darwin-install_only_stripped.tar.gz',
      sha256: '95dd397e3aef4cc1846867cf20be704bdd74edd16ea8032caf01e48f0c53d65d',
    },
    zig: {
      url: 'https://ziglang.org/download/0.13.0/zig-macos-aarch64-0.13.0.tar.xz',
      sha256: '46fae219656545dfaf4dce12fb4e8685cec5b51d721beee9389ab4194d43394c',
    },
    java: {
      url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_aarch64_mac_hotspot_21.0.13.1_2.tar.gz',
      sha256: '48067f2b7c958ed104a9d8a5749be7d25220b0a356b4d2d1bcfaab3e16ad0b14',
    },
  },
  'macos-x86_64': {
    python: {
      url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.12.7%2B20241016-x86_64-apple-darwin-install_only_stripped.tar.gz',
      sha256: '848405b92bda20fad1f9bba99234c7d3f11e0b31e46f89835d1cb3d735e932aa',
    },
    zig: {
      url: 'https://ziglang.org/download/0.13.0/zig-macos-x86_64-0.13.0.tar.xz',
      sha256: '8b06ed1091b2269b700b3b07f8e3be3b833000841bae5aa6a09b1a8b4773effd',
    },
    java: {
      url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_mac_hotspot_21.0.13.1_2.tar.gz',
      sha256: '1b5eff1741bb83d32e2e19aade71452bb42e40f047c01d3e178d438304c9a26d',
    },
  },
  'linux-x86_64': {
    python: {
      url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.12.7%2B20241016-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz',
      sha256: '3a4d53a7ba3916c0c1f35cbbe57068e2571b138389f29cf5c35367fec8f4c617',
    },
    zig: {
      url: 'https://ziglang.org/download/0.13.0/zig-linux-x86_64-0.13.0.tar.xz',
      sha256: 'd45312e61ebcc48032b77bc4cf7fd6915c11fa16e4aad116b66c9468211230ea',
    },
    java: {
      url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz',
      sha256: 'bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e',
    },
  },
};
// Modules a student program needs: core library, the compiler (javac) and common extras.
const JAVA_MODULES = [
  'java.base',
  'java.logging',
  'java.xml',
  'java.sql',
  'jdk.compiler',
  'jdk.zipfs',
  'jdk.unsupported',
];

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');
const outDir = path.join(appDir, 'src-tauri', 'runtimes');
const cacheDir = path.resolve(appDir, '..', '..', '.local', 'runtime-cache');

const hostOs = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform];
const hostArch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
if (!hostOs || !hostArch) throw new Error(`Unsupported host ${process.platform}/${process.arch}`);
const win = hostOs === 'windows';
const exe = win ? '.exe' : '';
const sep = win ? '\\' : '/';
const tarBin = win
  ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  : 'tar';

const log = (msg) => console.log(`[runtimes] ${msg}`);

async function download(url, file, expectedSha256) {
  if (!expectedSha256 || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    throw new Error(`Missing or invalid SHA-256 checksum for ${url}`);
  }
  if (existsSync(file) && (await sha256(file)) === expectedSha256) {
    log(`cached ${path.basename(file)}`);
    return file;
  }
  await mkdir(path.dirname(file), { recursive: true });
  const maxAttempts = 4;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      log(`downloading ${url} (attempt ${attempt}/${maxAttempts})`);
      const res = await fetch(url, {
        redirect: 'follow',
        headers: { 'user-agent': 'platform-runtime-fetch' },
      });
      if (!res.ok || !res.body) throw new Error(`GET ${url} -> ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(file));
      const actual = await sha256(file);
      if (actual !== expectedSha256) {
        await rm(file, { force: true });
        throw new Error(`SHA-256 mismatch for ${url}: ${actual} != ${expectedSha256}`);
      }
      return file;
    } catch (err) {
      lastError = err;
      await rm(file, { force: true }).catch(() => undefined);
      if (attempt < maxAttempts) {
        const delayMs = 1000 * 2 ** (attempt - 1);
        log(`download failed (${err instanceof Error ? err.message : String(err)}); retrying in ${delayMs}ms`);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastError;
}

async function sha256(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

async function extract(archive, dest) {
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  execFileSync(tarBin, ['-xf', archive, '-C', dest], { stdio: 'inherit' });
}

async function onlyChild(dir) {
  const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory());
  if (entries.length !== 1) throw new Error(`Expected one folder in ${dir}`);
  return path.join(dir, entries[0].name);
}

async function fetchPython(work, pinned) {
  const name = path.basename(decodeURIComponent(new URL(pinned.python.url).pathname));
  const archive = await download(
    pinned.python.url,
    path.join(cacheDir, name),
    pinned.python.sha256,
  );
  const tmp = path.join(work, 'python');
  await extract(archive, tmp);
  await cp(path.join(tmp, 'python'), path.join(outDir, 'python'), {
    recursive: true,
    verbatimSymlinks: true,
  });
  return {
    language: 'PYTHON',
    version: PYTHON.version,
    dir: 'python',
    sourceFile: 'main.py',
    compile: null,
    run: [win ? `{runtime}${sep}python.exe` : `{runtime}/bin/python3`, '-I', '-X', 'utf8', '{src}'],
  };
}

async function fetchZig(work, pinned) {
  const name = path.basename(new URL(pinned.zig.url).pathname);
  const archive = await download(
    pinned.zig.url,
    path.join(cacheDir, name),
    pinned.zig.sha256,
  );
  const tmp = path.join(work, 'zig');
  await extract(archive, tmp);
  const root = await onlyChild(tmp);
  await rm(path.join(root, 'doc'), { recursive: true, force: true });
  await cp(root, path.join(outDir, 'zig'), { recursive: true, verbatimSymlinks: true });
  // Zig's libc++ does not ship GNU's <bits/stdc++.h>, which students commonly include.
  const shimDir = path.join(outDir, 'zig', 'shim', 'bits');
  await mkdir(shimDir, { recursive: true });
  await writeFile(
    path.join(shimDir, 'stdc++.h'),
    `#pragma once
#include <algorithm>
#include <any>
#include <array>
#include <atomic>
#include <bitset>
#include <cassert>
#include <cctype>
#include <cerrno>
#include <cfloat>
#include <chrono>
#include <cinttypes>
#include <climits>
#include <cmath>
#include <complex>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <deque>
#include <exception>
#include <forward_list>
#include <fstream>
#include <functional>
#include <future>
#include <initializer_list>
#include <iomanip>
#include <ios>
#include <iosfwd>
#include <iostream>
#include <istream>
#include <iterator>
#include <limits>
#include <list>
#include <locale>
#include <map>
#include <memory>
#include <mutex>
#include <new>
#include <numeric>
#include <optional>
#include <ostream>
#include <queue>
#include <random>
#include <ratio>
#include <regex>
#include <scoped_allocator>
#include <set>
#include <shared_mutex>
#include <sstream>
#include <stack>
#include <stdexcept>
#include <streambuf>
#include <string>
#include <string_view>
#include <system_error>
#include <thread>
#include <tuple>
#include <type_traits>
#include <typeindex>
#include <typeinfo>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <valarray>
#include <variant>
#include <vector>
`,
  );
  const zig = `{runtime}${sep}zig${exe}`;
  const env = { ZIG_GLOBAL_CACHE_DIR: `{cache}${sep}zig` };
  const linkMath = hostOs === 'linux' ? ['-lm'] : [];
  return [
    {
      language: 'C',
      version: ZIG.version,
      dir: 'zig',
      sourceFile: 'main.c',
      compile: [zig, 'cc', '-std=c11', '-O2', '-o', '{exe}', '{src}', ...linkMath],
      run: ['{exe}'],
      env,
    },
    {
      language: 'CPP',
      version: ZIG.version,
      dir: 'zig',
      sourceFile: 'main.cpp',
      compile: [
        zig,
        'c++',
        '-std=c++17',
        '-O2',
        '-isystem',
        `{runtime}${sep}shim`,
        '-o',
        '{exe}',
        '{src}',
        ...linkMath,
      ],
      run: ['{exe}'],
      env,
    },
  ];
}

async function fetchJava(work, pinned) {
  const name = path.basename(new URL(pinned.java.url).pathname);
  const version = JAVA.version;
  const archive = await download(pinned.java.url, path.join(cacheDir, name), pinned.java.sha256);
  const tmp = path.join(work, 'jdk');
  await extract(archive, tmp);
  let home = await onlyChild(tmp);
  if (existsSync(path.join(home, 'Contents', 'Home'))) home = path.join(home, 'Contents', 'Home');
  const jlink = path.join(home, 'bin', `jlink${exe}`);
  const target = path.join(outDir, 'java');
  await rm(target, { recursive: true, force: true });
  log('building slim Java runtime with jlink');
  execFileSync(
    jlink,
    [
      '--add-modules',
      JAVA_MODULES.join(','),
      '--strip-debug',
      '--no-man-pages',
      '--no-header-files',
      '--output',
      target,
    ],
    { stdio: 'inherit' },
  );
  // Generate the default CDS archive (`classes.jsa`) for faster javac and student JVM startup.
  const javaBin = path.join(target, 'bin', `java${exe}`);
  log('generating Java CDS archive');
  execFileSync(javaBin, ['-Xshare:dump'], { stdio: 'inherit' });
  execFileSync(javaBin, ['-Xshare:on', '-version'], { stdio: 'inherit' });
  // jlink already copies the legal notices of every module it includes into `legal/`.
  return {
    language: 'JAVA',
    version,
    dir: 'java',
    sourceFile: 'Main.java',
    // glibc otherwise reserves a large malloc arena per JVM thread, which counts against RLIMIT_AS.
    env: { MALLOC_ARENA_MAX: '2' },
    compile: [
      `{runtime}${sep}bin${sep}javac${exe}`,
      '-J-Xmx512m',
      '-J-XX:+UseSerialGC',
      '-J-XX:TieredStopAtLevel=1',
      '-encoding',
      'UTF-8',
      '-d',
      '{out}',
      '{src}',
    ],
    // Small fixed JVM reservations keep the process under the runner's address-space limit.
    run: [
      `{runtime}${sep}bin${sep}java${exe}`,
      '-Xmx{memMb}m',
      '-Xss8m',
      '-XX:+UseSerialGC',
      '-XX:TieredStopAtLevel=1',
      '-XX:ReservedCodeCacheSize=64m',
      '-XX:CompressedClassSpaceSize=64m',
      '-XX:MaxMetaspaceSize=128m',
      '-Dfile.encoding=UTF-8',
      '-cp',
      '{out}',
      '{main}',
    ],
  };
}

async function sizeOf(dir) {
  let total = 0;
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) total += (await stat(path.join(e.parentPath ?? e.path, e.name))).size;
  }
  return total;
}

/** Tauri refuses to bundle a symlink whose target is missing, so remove any such link. */
async function dropDanglingLinks(dir) {
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    const file = path.join(e.parentPath ?? e.path, e.name);
    if (!(await lstat(file)).isSymbolicLink()) continue;
    try {
      await stat(file);
    } catch {
      log(`removing broken link ${path.relative(outDir, file)}`);
      await rm(file, { force: true });
    }
  }
}

async function main() {
  if (process.argv.includes('--clean')) await rm(cacheDir, { recursive: true, force: true });
  for (const d of ['python', 'zig', 'java'])
    await rm(path.join(outDir, d), { recursive: true, force: true });
  await rm(path.join(outDir, 'manifest.json'), { force: true });
  const targetKey = `${hostOs}-${hostArch}`;
  const pinned = PINNED_RUNTIMES[targetKey];
  if (!pinned) throw new Error(`No pinned runtimes for ${targetKey}`);
  const work = path.join(os.tmpdir(), `platform-runtimes-${process.pid}`);
  await mkdir(work, { recursive: true });
  try {
    const runtimes = [
      await fetchPython(work, pinned),
      ...(await fetchZig(work, pinned)),
      await fetchJava(work, pinned),
    ];
    for (const d of ['python', 'zig', 'java']) {
      await dropDanglingLinks(path.join(outDir, d));
      if (!win) execFileSync('chmod', ['-R', 'u+w', path.join(outDir, d)]);
    }
    const manifest = {
      schemaVersion: 1,
      os: hostOs,
      arch: hostArch,
      generatedAt: new Date().toISOString(),
      runtimes,
    };
    await writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    for (const d of ['python', 'zig', 'java'])
      log(`${d}: ${((await sizeOf(path.join(outDir, d))) / 1048576).toFixed(0)} MB`);
    log(`wrote ${path.join(outDir, 'manifest.json')} for ${hostOs}-${hostArch}`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

await main();
