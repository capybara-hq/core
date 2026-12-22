#!/bin/sh
# From a published checkout. The host needs neither a JavaScript runtime nor Cosign.
set +x
set -eu
umask 077
cd -P "$(dirname "$0")/.."
unset PERL5OPT PERL5LIB PERLLIB
exec perl docker/personal.pl "$@"
