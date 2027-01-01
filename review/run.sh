set -u
node --version
npm ci --ignore-scripts --no-audit --no-fund > ci.log 2>&1; echo "STEP npm-ci exit=$?"
node --test --test-reporter=tap > all.log 2>&1; echo "STEP all tests exit=$?"; grep -E "^# (tests|pass|fail) " all.log
node . demo > /dev/null; echo "STEP demo exit=$?"
node review/check.mjs; echo "STEP review exit=$?"
node review/suggest.mjs; echo "STEP suggestion exit=$?"
git diff --exit-code --stat; echo "STEP tree clean exit=$?"
