#!/bin/sh
# Run from the repository root with Zig 0.13.0 on PATH.
set -eu
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
archive=source/ndisc6-1.0.8.tar.bz2
test "$(shasum -a 256 "$archive" | cut -d' ' -f1)" = 1f2fb2dc1172770aa5a09d39738a44d8b753cc5e2e25e306ca78682f9fea0b4f
tar -xjf "$archive" -C "$build"
cd "$build/ndisc6-1.0.8"
zig cc -target aarch64-linux-musl -static -Os -s -Iinclude -DRDISC -DPACKAGE_BUILD_HOSTNAME='"local"' -DPACKAGE_CONFIGURE_INVOCATION='"static"' -include gettext.h '-D_(s)=s' '-DN_(s)=s' -D_GNU_SOURCE -DHAVE_GETOPT_H -DHAVE_CLOCK_GETTIME -DVERSION='"1.0.8"' -DPACKAGE='"ndisc6"' -DLOCALEDIR='"/usr/share/locale"' src/ndisc.c -o "$OLDPWD/rdisc6.new"
shasum -a 256 "$OLDPWD/rdisc6.new"
