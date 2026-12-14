import { readChromeRelease } from "../src/chrome";
import { getPublishedRelease } from "../src/releases";
import { releaseBucket } from "../src/bucket";
export const dynamic = "force-dynamic";
function Mark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      ›_
    </span>
  );
}
function Preview() {
  return (
    <div className="product-preview" aria-label="Slackとターミナルを並べた利用イメージ">
      <div className="preview-top">
        <span className="window-dots">● ● ●</span>
        <span>YOUR WORKSPACE / NOSCRATCH</span>
        <span className="preview-live">LOCAL</span>
      </div>
      <div className="preview-main">
        <aside className="preview-sidebar">
          <b>
            N<span>nowly</span>
          </b>
          <p>CHANNELS</p>
          <div># general</div>
          <div className="selected"># product</div>
          <div># engineering</div>
          <p>DIRECT MESSAGES</p>
          <div>○ You</div>
        </aside>
        <div className="preview-conversation">
          <div className="channel-title">
            # product <span>会話のすぐそばに、作業場を。</span>
          </div>
          <div className="message">
            <span className="avatar coral">M</span>
            <div>
              <b>
                Member <small>10:24</small>
              </b>
              <p>この変更、確認できますか？</p>
            </div>
          </div>
          <div className="message">
            <span className="avatar lavender">Y</span>
            <div>
              <b>
                You <small>10:25</small>
              </b>
              <p>手元の環境で確認してみます。</p>
            </div>
          </div>
          <div className="terminal-window">
            <div className="terminal-top">
              <span>
                <i /> Noscratch
              </span>
              <span>⌘ K</span>
            </div>
            <div className="terminal-tabs">
              ~/workspaces/product <span>+ 新しいターミナル</span>
            </div>
            <div className="terminal-code">
              <p>
                <span className="muted">~/workspaces/product</span>
              </p>
              <p>
                <span className="green">❯</span> codex
              </p>
              <br />
              <p className="cream">会話の文脈を、作業につなぐ。</p>
              <p className="muted">確認・実装・返信まで、この場所から。</p>
              <br />
              <p>
                <span className="green">❯</span> <span className="cursor" />
              </p>
            </div>
          </div>
          <div className="preview-compose">
            メッセージを入力… <span>↵</span>
          </div>
        </div>
      </div>
      <div className="preview-caption">
        INTERFACE ILLUSTRATION <span>画面は利用イメージです</span>
      </div>
    </div>
  );
}
export default async function Page() {
  const bucket = releaseBucket();
  const [published, chrome] = await Promise.all([getPublishedRelease(bucket), readChromeRelease(bucket)]);
  const chromeHref = chrome ? `/releases/chrome/versions/${chrome.version}/${chrome.assets[0].name}` : null;
  const release = published?.assets.some(
    (asset) => asset.kind === "dmg" && asset.name.startsWith("Noscratch-"),
  )
    ? published
    : null;
  const dmg = release?.assets.find((x) => x.kind === "dmg");
  const href = dmg && release ? `/releases/versions/${release.version}/${dmg.name}` : null;
  return (
    <>
      <header className="site-header">
        <a className="wordmark" href="/" aria-label="Noscratch トップ">
          <Mark />
          <span>
            Noscratch<span className="by-nowly">by nowly</span>
          </span>
        </a>
        <nav aria-label="メインナビゲーション">
          <a href="#features">できること</a>
          <a href="#setup">はじめ方</a>
          <a className="nav-download" href="#download">
            ダウンロード <span>↗</span>
          </a>
        </nav>
      </header>
      <main>
        <section className="hero">
          <div className="hero-copy">
            <div className="eyebrow">
              <span /> FROM CONVERSATION TO CREATION
            </div>
            <h1>
              会話の続きから、
              <br />
              仕事を
              <span className="accent-word">
                進める
                <svg viewBox="0 0 300 20" aria-hidden="true">
                  <path d="M4 12 Q140 -3 294 10" />
                </svg>
              </span>
              。
            </h1>
            <p className="hero-description">
              Slack・Chatwork・Gmail・X・Teamsで話して、ターミナルで動かす。
              <br />
              行き来していた作業を、ひとつの流れに。
            </p>
            <div className="hero-actions">
              <a className="button primary" href={href ?? "#download"}>
                <span>↓</span> {href ? "Mac版をダウンロード" : "配布準備について"}
              </a>
              <a className="text-link" href="#setup">
                はじめ方を見る <span>↗</span>
              </a>
            </div>
            <p className="requirements">
              macOS · Apple Silicon <span>/</span> Chrome拡張と一緒に使います
            </p>
          </div>
          <div className="hero-aside">
            <span>
              LESS SWITCHING.
              <br />
              MORE DOING.
            </span>
            <div className="orbital">↗</div>
            <p>
              会話を止めずに、
              <br />
              次の一手へ。
            </p>
          </div>
        </section>
        <section className="showcase" aria-label="利用イメージ">
          <div className="showcase-note">
            <span>01 / YOUR NEW WORKSPACE</span>
            <p>いつものSlackに、もうひとつの作業場。</p>
          </div>
          <Preview />
        </section>
        <section className="features section" id="features">
          <div className="section-heading">
            <div className="eyebrow">BUILT FOR YOUR FLOW</div>
            <h2>
              話す。動かす。
              <br />
              その間を、なめらかに。
            </h2>
            <p>
              必要な文脈と、使い慣れた作業環境。
              <br />
              どちらも手元に置いたまま。
            </p>
          </div>
          <div className="feature-grid">
            <article>
              <span className="feature-icon">⌘</span>
              <div className="feature-number">01 / CONTEXT</div>
              <h3>会話から、すぐ作業へ。</h3>
              <p>
                対応サイトの会話を見ながら、ターミナルを開く。ワークスペースごとの作業フォルダーで、確認も実装も始められます。
              </p>
            </article>
            <article>
              <span className="feature-icon">›_</span>
              <div className="feature-number">02 / LOCAL</div>
              <h3>作業は、あなたのMacで。</h3>
              <p>
                ネイティブアプリとChrome拡張をペアリング。普段のローカル環境でコマンドを動かし、作業を続けられます。
              </p>
            </article>
            <article>
              <span className="feature-icon">↗</span>
              <div className="feature-number">03 / TOOLS</div>
              <h3>使えるツールが、見える。</h3>
              <p>
                拡張からツール一覧と内容を確認。Slack・Chatworkの情報確認や返信操作を、内容を確かめながら進められます。
              </p>
            </article>
            <article>
              <span className="feature-icon">X</span>
              <div className="feature-number">04 / X</div>
              <h3>Xのリプライ・引用・ポストも。</h3>
              <p>
                ポストの「LLMでリプライ」「LLMで引用」、ホームの「LLMでポスト」から文案を作成。本文入りの投稿画面を開き、投稿はあなたが「ポストする」を押して行います。
              </p>
            </article>
          </div>
        </section>
        <section className="setup section" id="setup">
          <div className="section-heading">
            <div className="eyebrow">A SMALL SETUP. A BETTER FLOW.</div>
            <h2>
              いつもの仕事に、
              <br />
              つなぐだけ。
            </h2>
          </div>
          <ol>
            <li>
              <span>01</span>
              <div>
                <h3>Macアプリをインストール</h3>
                <p>DMGを開き、Noscratchをアプリケーションフォルダーへ移動して起動します。</p>
                <p>
                  旧Slack
                  Terminalをお使いの場合は、作業を保存して旧アプリを終了し、Applications外へバックアップしてから追加してください。設定とペアリングは引き継がれます。
                </p>
              </div>
            </li>
            <li>
              <span>02</span>
              <div>
                <h3>Chrome拡張を追加してペアリング</h3>
                <p>
                  Chrome拡張のZIPをダウンロードして展開し、Noscratch-Chrome フォルダーを置いたままにできる場所へ移します（おすすめ：~/Noscratch/Noscratch-Chrome）。Chromeで chrome://extensions を開き、デベロッパーモードをオンにして「パッケージ化されていない拡張機能を読み込む」からそのフォルダーを選びます。Macアプリが起動していれば、10秒ほどで接続できます。
                </p>
                <p>Macアプリを起動し、拡張の接続画面からペアリングして、SlackやXなどのページを再読み込みします。
                </p>
              </div>
            </li>
            <li>
              <span>03</span>
              <div>
                <h3>作業フォルダーを選んで、スタート</h3>
                <p>
                  ワークスペースに作業フォルダーを設定。Codexを使う場合は、Codex
                  CLIのインストールとログインを先に済ませてください。
                </p>
              </div>
            </li>
          </ol>
        </section>
        <section className="download section" id="download">
          <div className="download-copy">
            <Mark />
            <div className="eyebrow">READY WHEN YOU ARE</div>
            <h2>
              次の一手を、
              <br />
              会話のそばから。
            </h2>
            <p>Noscratch for Mac</p>
          </div>
          <div className="download-card">
            <span className="platform">macOS / APPLE SILICON</span>
            <h3>{release ? `Version ${release.version}` : "配布準備中"}</h3>
            <p>
              {href
                ? "署名・公証済みのMacアプリをダウンロードできます。"
                : "Macアプリの署名・公証と配布の最終確認を進めています。ダウンロードは準備が整い次第、このページに掲載します。"}
            </p>
            {href ? (
              <a className="button primary" href={href}>
                ↓ Mac版をダウンロード{" "}
                <small>DMG · {Math.ceil((dmg?.size ?? 0) / 1024 / 1024)} MB</small>
              </a>
            ) : (
              <span className="button unavailable" aria-disabled="true">
                ダウンロード準備中
              </span>
            )}
            {chromeHref && chrome ? (
              <a className="button chrome-download" href={chromeHref}>
                ↓ Chrome拡張をダウンロード <small>ZIP · v{chrome.version}</small>
              </a>
            ) : <p>Chrome拡張のZIPは準備中です。</p>}
            <p className="download-note">Chrome拡張は展開して手動でインストールする初期配布版です。<a href="#setup">インストール手順を見る ↗</a><br />Intel Mac / Windows版のアプリは現在配布していません。</p>
          </div>
        </section>
        <section className="faq section">
          <div className="eyebrow">GOOD TO KNOW</div>
          <h2>使い始める前に。</h2>
          <div className="faq-grid">
            <article>
              <h3>Slackなどの公式アプリですか？</h3>
              <p>
                nowlyが開発する独立したアプリです。Slack・Chatwork・Google・Xの公式製品ではなく、各社による提供・承認を示すものではありません。
              </p>
            </article>
            <article>
              <h3>メッセージが自動で送られますか？</h3>
              <p>
                操作やツールの実行に応じて返信できます。送信する内容と宛先を確認して使ってください。
              </p>
            </article>
            <article>
              <h3>Xに自動で投稿されますか？</h3>
              <p>
                されません。Noscratchは本文入りのXの投稿画面を開くところまでです。内容を確認して「ポストする」を押したときだけ投稿されます。
              </p>
            </article>
            <article>
              <h3>作業データはどこで処理されますか？</h3>
              <p>
                ターミナルはMac上で動きます。SlackやXなどの対応サイト、Codexなどの外部サービスを利用する操作では、各サービスへ必要な情報が送られます。
              </p>
            </article>
            <article>
              <h3>アップデートはどう届きますか？</h3>
              <p>
                配布版のMacアプリから更新を確認できます。作業中はインストールを待機し、作業を終えてから更新できます。
              </p>
              <p>Chrome拡張のZIP版は自動更新されません。作業を保存して端末と実行中ツールを終了し、新しいZIPを展開して、読み込み済みの同じフォルダー内のファイルを置き換えてください。拡張を削除せず、Chrome拡張の再読み込みボタンを押してからSlackやXなどのページを再読み込みします。フォルダーは削除・移動しないでください。
              </p>
            </article>
          </div>
        </section>
      </main>
      <footer>
        <a className="wordmark" href="/">
          <Mark />
          <span>Noscratch</span>
        </a>
        <p>Less switching. More doing.</p>
        <a href="/privacy">プライバシーポリシー</a>
        <a href="https://nowly.co.jp">nowly.co.jp ↗</a>
        <small>© {new Date().getFullYear()} nowly</small>
      </footer>
    </>
  );
}
