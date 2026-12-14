#!/bin/sh
# Retired 2026-12-02. This URL started Noscratch without administrator rights
# (curl -fsSL https://noscratch.nowly.co.jp/run.sh | sh, and npx -y https://noscratch.nowly.co.jp/noscratch.tgz).
# It stays because npx keeps the old package on every Mac that ran it once, and that package's bin
# fetches this URL and runs it with sh -c: keep it a #!/bin/sh script runnable with any arguments.
printf '%s\n' 'Noscratch: この起動方法（npx / curl）は終了しました。' 'https://noscratch.nowly.co.jp からアプリをダウンロードしてください。' '~/Applications に置いた Noscratch は、Finder や Launchpad からそのまま開けます。' >&2
exit 1
