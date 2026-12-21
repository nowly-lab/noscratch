"""Package only built Chrome runtime assets; never ship source/profile credentials."""
from pathlib import Path
import json,hashlib,base64,zipfile,re
from datetime import datetime,timezone
ROOT=Path(__file__).resolve().parents[2]
source=ROOT/'.dwarf/terminal/extension'
version=json.loads((ROOT/'product-version.json').read_text())['version']
assert re.fullmatch(r'(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})',version) and all(int(n)<=65535 for n in version.split('.')) and version!='0.0.0'
manifest=json.loads((source/'manifest.json').read_text())
# The Chrome Web Store rejects manifest.key; unpacked IDs are derived from the folder path.
assert manifest['version']==version and 'key' not in manifest
files=['onboarding.html','onboarding.js','onboarding.css','reply-preparation.js','inline-panels.js','manifest.json','background.js','content.js','slack-context.js','chatwork-context.js','gmail-context.js','x-context.js','teams-context.js','popup.html','popup.css','popup.js','offscreen/offscreen.html','offscreen/index.js','tool-catalog.json','provider-artifacts.json','adapters/providers.js']
# Catch missing manifest/HTML referenced entrypoints before publication.
files+=['icons/icon-16.png','icons/icon-32.png','icons/icon-48.png','icons/icon-128.png']
assert manifest['side_panel']['default_path']=='popup.html' and 'sidePanel' in manifest['permissions'] and 'default_popup' not in manifest['action']
refs=[manifest['side_panel']['default_path']]+list(manifest['icons'].values())
refs+=[manifest['background']['service_worker']]
for content in manifest['content_scripts']: refs+=content['js']
for resource in manifest.get('web_accessible_resources',[]):refs+=resource['resources']
for name in files:
 assert (source/name).is_file() and not (source/name).is_symlink(),name
 if name.endswith('.html'):
  for ref in re.findall(r'(?:src|href)="([^"]+)"',(source/name).read_text()):
   if not re.match(r'^[a-z]+:',ref):refs.append(str((Path(name).parent/ref).as_posix()))
assert set(refs)<=set(files),set(refs)-set(files)
readme=f"""Noscratch Chrome 初期配布版
1. ZIPを展開し、Noscratch-Chromeフォルダーを置いたままにできる場所へ移します（おすすめ：~/Noscratch/Noscratch-Chrome）。読み込んだあとにフォルダーを移動・削除すると動作しなくなります。
2. Chromeで chrome://extensions を開き、デベロッパーモードをオンにします。
3. 「パッケージ化されていない拡張機能を読み込む」で、置いたNoscratch-Chromeフォルダーを選びます。Noscratch Macアプリが起動していれば、10秒ほどで接続できます。
4. 同じバージョンのNoscratch Macアプリ（{version}）を起動し、初期設定タブで接続を確認してSlack・Chatworkを再読込します。
5. 拡張追加時に開く初期設定タブで、Macアプリの起動・LLMのインストール/ログイン・作業場所・返信ロールを確認します。途中で閉じても、メッセージのボタンから続きへ戻れます。
6. ChromeのツールバーでNoscratchアイコンを押すと、ブラウザー横のサイドパネルが開きます。境界をドラッグして横幅を調整できます。ツール一覧で実行許可を設定します。初期値はAuto。Askは実行ごとに確認（20秒以内）、Autoは確認なしで実行します。サービスの既定値をツールごとに上書きできます。
7. サイドパネルの「返信のセットアップ」で、サイトごとにLLM・作業場所・返信ロールを保存できます。未設定ならClaude Code・現在の作業場所・同期/同僚/上司のロールを使用します。Claude CodeまたはCodexのCLIをMacにインストールしログインしてください。
8. Slack・Chatwork・Gmail・Xのメッセージで「自分のLLMで安全に送信」を押すと、選択したLLMがNoscratch Macアプリで起動し、メッセージの下に「Noscratch で対話中」と表示されます。「アプリで開く」でMacアプリの会話を前面に出し、「終了」でLLMを停止します。
9. 虫めがねのボタン（「ナレッジを探して自分のLLMで返信」）を押すと、LLMが作業フォルダー内のknowledgeフォルダーのファイルとコードを読んでから返信案を作り、参考にしたファイルを案の下に挙げます。送信は同じくMacアプリで確認してから行います（Noscratch 0.6.15以降）。
0.5.19以前からの移行（一度だけ）：古いNoscratch拡張をChromeから削除し、新しい版のフォルダーを読み込み直してください（拡張内の保存設定は初期化されます）。
0.5.20以降の更新：作業を保存して端末/実行中ツールを終了し、同じフォルダー内のファイルを新しい版に置き換え、Chrome拡張の再読み込みボタン、Slackの再読み込みの順に操作します。拡張は削除しないでください。
このZIP版は自動更新されません。フォルダーを削除・移動すると動作しなくなります。
"""
out=ROOT/'.dwarf/releases/chrome'/version
out.mkdir(parents=True,exist_ok=True)
archive=out/f'Noscratch-Chrome-{version}.zip'
with zipfile.ZipFile(archive,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=9) as z:
 for name in files+['README-ja.txt']:
  data=readme.encode() if name=='README-ja.txt' else (source/name).read_bytes()
  info=zipfile.ZipInfo(('' if name=='README-ja.txt' else 'Noscratch-Chrome/')+name,date_time=(2026,1,1,0,0,0))
  info.external_attr=0o100644<<16;info.compress_type=zipfile.ZIP_DEFLATED
  z.writestr(info,data)
data=archive.read_bytes()
descriptor={'version':version,'publishedAt':datetime.fromtimestamp((source/'manifest.json').stat().st_mtime,timezone.utc).isoformat().replace('+00:00','Z'),'assets':[{'name':archive.name,'kind':'zip','size':len(data),'sha512':base64.b64encode(hashlib.sha512(data).digest()).decode()}]}
(out/'release.json').write_text(json.dumps(descriptor,indent=2)+'\n')
# The Chrome Web Store wants manifest.json at the ZIP root and no install README.
store_out=ROOT/'.dwarf/releases/webstore'/version
store_out.mkdir(parents=True,exist_ok=True)
store_archive=store_out/f'Noscratch-WebStore-{version}.zip'
with zipfile.ZipFile(store_archive,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=9) as z:
 for name in files:
  info=zipfile.ZipInfo(name,date_time=(2026,1,1,0,0,0))
  info.external_attr=0o100644<<16;info.compress_type=zipfile.ZIP_DEFLATED
  z.writestr(info,(source/name).read_bytes())
print(json.dumps({'archive':str(archive),'webstoreArchive':str(store_archive),'files':len(files),'version':version,'size':len(data)}))
