#!/bin/bash
# NWA Car Guy inventory collector — nightly entry point.
# launchd runs this at 02:30 local (see com.nwacarguy.collector.plist);
# output is captured by launchd into collector.log in this folder.
# You can also run it by hand:  ./run.sh
cd "$(dirname "$0")" || exit 1
# Homebrew (Apple Silicon + Intel) so `node` is found under launchd's
# minimal environment.
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
exec node runner.mjs
