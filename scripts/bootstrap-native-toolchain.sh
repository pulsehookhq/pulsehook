#!/usr/bin/env sh
# Installs the native build toolchain without root: CMake + Ninja into a
# repo-local venv (.tools/venv, gitignored) and Clippy via rustup.
# liburing, llhttp, simdjson and doctest are fetched by CMake at pinned
# versions (see packages/ingress-cpp/CMakeLists.txt), not installed here.
set -eu
cd "$(dirname "$0")/.."
python3 -m venv .tools/venv
.tools/venv/bin/pip install --quiet --upgrade pip
.tools/venv/bin/pip install --quiet "cmake==3.31.6" "ninja==1.11.1.4"
if command -v rustup >/dev/null 2>&1 || [ -x "$HOME/.cargo/bin/rustup" ]; then
  "${HOME}/.cargo/bin/rustup" component add clippy rustfmt >/dev/null
fi
echo "Toolchain ready. Add to PATH:  export PATH=\"$(pwd)/.tools/venv/bin:\$HOME/.cargo/bin:\$PATH\""
.tools/venv/bin/cmake --version | head -1
.tools/venv/bin/ninja --version
