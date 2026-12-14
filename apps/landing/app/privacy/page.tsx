import "./privacy.css";

export const metadata = {
  title: "プライバシーポリシー | Noscratch",
  description: "Noscratchの会話データ、LLM連携、ローカル設定、障害診断の取り扱いについて。",
};

export default function PrivacyPage() {
  return (
    <>
      <header className="site-header">
        <a className="wordmark" href="/" aria-label="Noscratch トップ">
          <span className="brand-mark" aria-hidden="true">›_</span>
          <span>Noscratch</span>
        </a>
        <nav aria-label="ページ案内"><a href="/">トップへ戻る ↗</a></nav>
      </header>
      <main className="privacy-page" id="main-content">
        <p className="privacy-eyebrow">PRIVACY</p>
        <h1>プライバシーポリシー</h1>
        <p className="privacy-date">更新日：2026年11月14日</p>
        <p>
          合同会社nowly（以下「当社」）は、Noscratch Chrome拡張機能、Noscratch Macアプリおよびその配布サイトにおいて、次のとおり情報を取り扱います。
        </p>

        <section aria-labelledby="conversation-data">
          <h2 id="conversation-data">1. 会話と作業に使う情報</h2>
          <p>
            対応するSlack・Chatwork・Gmail・X・Microsoft Teams（個人用、teams.live.com）のページで、対象の会話・メール・ポストの本文、送信者名・識別子・メールアドレス・Xのユーザー名・TeamsのアカウントID等、ワークスペース・ルーム・スレッド・ポストの識別子、対象ページのURL、Xの投稿欄に入力済みの文などを処理します。対象の会話を把握し、返信文の作成や利用者が求める作業を行うために使用します。すべてのウェブサイトを対象とする閲覧履歴の収集は行いません。
          </p>
          <p>
            必要な会話の文脈やツールの結果を、認証されたローカル接続でMacアプリに渡します。Claude CodeまたはCodexを使用すると、会話の文脈、入力、作業フォルダー内の必要な情報などが、選択したCLI・LLMの提供元に送信される場合があります。処理・保存・利用の条件は、各サービスの規約、プライバシーポリシーおよび利用者の設定に従います。
          </p>
          <p>
            ターミナルはMac上で動作しますが、すべての処理がMac内で完結するわけではありません。機密情報を扱う際は、選択したCLI・LLMや接続先サービスの設定と利用条件を確認してください。
          </p>
        </section>

        <section aria-labelledby="local-settings">
          <h2 id="local-settings">2. 設定と接続情報</h2>
          <p>
            拡張機能は、Macとのペアリング識別子・秘密情報、ツールの許可設定、セッションの参照情報、更新や未確定操作の状態をローカルに保存します。LLMの選択、作業場所、返信ロール、カスタムロールの説明などは、Macアプリの専用プロファイルにサイト別に保存します。
          </p>
          <p>
            対応サイトを操作する際は、そのサイトにログインしている既存のセッション情報を、当該サイトのページ内でそのサービスのAPIにアクセスするために使用します。認証情報を広告や別サービスへのログインのために利用することはありません。Xでは、ログイン中のアカウントのユーザー名とページに表示されている内容だけを使用し、XのAPIや認証情報にはアクセスしません。
          </p>
        </section>

        <section aria-labelledby="tool-actions">
          <h2 id="tool-actions">3. ツールによる読み取り・送信</h2>
          <p>
            Slack・Chatworkでは、許可されたツールによって会話を読み取り、メッセージを送信できます。Gmailでは、許可されたツールによってメールを読み取り、利用者がMacアプリで「送信」を押したときに、選んだメールへの「全員に返信」をGmailの画面のボタン操作で送信します。下書きの保存は行いません。Microsoft Teams（個人用）では、許可されたツールによって開いているチャットのメッセージを読み取り、利用者がMacアプリで「送信」を押したときに、そのチャットの入力欄と送信ボタンを操作して、選んだメッセージを引用しない通常のメッセージとして送信します。Xでは、表示中のポストを読み取り、許可されたツールによって本文入りの投稿画面を開きます。リプライと新しいポストはXの公式投稿画面を新しいタブで開き、引用はX画面上のリポスト・「引用する」ボタンを操作して引用の投稿画面を開き、本文を入力します。投稿は利用者がX上で「ポストする」を押したときに行われ、Noscratchが直接投稿することはありません。Slackでは、返信にファイルを添付できます。添付するファイルは、利用者がMacアプリで選んだファイルと、LLMが作業フォルダー内から指定したファイル（隠しファイルを除く）です。Macアプリはファイル名・大きさ・パスを表示し、利用者が「送信」を押したときにだけファイルの中身を読み取り、拡張機能を通じてSlackにアップロードします。ファイルの中身をNoscratchが保存したり、Slack以外へ送信したりすることはありません。
          </p>
          <p>
            ツールの許可はAsk（実行ごとに確認）、Auto（確認なし）、Off（無効）から設定でき、初期値はAutoです。この許可は、LLMが拡張機能のツールを呼び出すときに確認するかどうかを決めるものです。Slack・Chatwork・Gmail・Teamsへの送信は、LLMが送信ツールを呼び出したあと、利用者がMacアプリで本文を確認して「送信」を押したときに行われます。送信ツールを使わない場合はOffにしてください。
          </p>
        </section>

        <section aria-labelledby="diagnostics">
          <h2 id="diagnostics">4. 障害診断と配信基盤</h2>
          <p>
            接続障害などの把握と安定性の改善のためにPostHog（米国リージョン）のエラー追跡を利用します。診断イベントに含める情報は、あらかじめ定義したエラーコード、製品コンポーネント、処理の種類、アプリのリリース、イベントごとに無作為に生成する識別子・発生日時などの診断メタデータです。
          </p>
          <p>
            会話本文、プロンプト、ターミナル出力、生のエラーメッセージやスタック、作業フォルダーのパス、認証情報は診断イベントに含めません。利用者のIPや位置情報をイベントに含めず、利用者のプロファイルも作成しない設定を使用します。ただし、通信事業者や診断基盤は通信の配送に必要な接続元IP等を処理する場合があります。
          </p>
          <p>
            配布サイトへのアクセスやアプリの更新確認では、Cloudflare等の配信基盤が、配信・障害対応に必要なIPアドレスやリクエスト情報を処理する場合があります。また、サイトの文字表示にGoogle Fontsを利用しており、フォントの読み込みに伴う通信情報が同サービスに送信されます。
          </p>
          <p>
            配布サイトでは、利用状況を把握してサービスを改善するため、Google LLC が提供する Google アナリティクスと Google タグ マネージャーを利用しています。閲覧したページの URL とタイトル、参照元、ページ上の操作（スクロール、リンクのクリック、ファイルのダウンロード）、ブラウザ・端末・画面サイズ・言語、IP アドレスとそこから推定されるおおよその地域、Cookie などの識別子が Google に送信されます。送信された情報は Google のプライバシーポリシーに基づいて管理されます。詳しくは<a href="https://policies.google.com/technologies/partner-sites">Google のサービスを使用するサイトやアプリから収集した情報の Google による使用</a>をご覧ください。送信を止めたい場合は<a href="https://tools.google.com/dlpage/gaoptout">Google アナリティクス オプトアウト アドオン</a>をご利用ください。Macアプリと拡張機能からは Google アナリティクスへ送信しません。
          </p>
        </section>

        <section aria-labelledby="data-use">
          <h2 id="data-use">5. 利用目的と外部サービス</h2>
          <p>
            情報は、会話に沿ったLLM作業・返信、対応サイトの操作、接続維持および障害診断に使用します。個人情報を販売したり、広告ターゲティング、信用評価や融資判断のために利用したりしません。
          </p>
          <p>
            選択されたCLI・LLMの提供元、操作対象のSlack・Chatwork・Google・Xのサービス、PostHog、Google Fonts、Google アナリティクス、Google タグ マネージャーおよびCloudflare等の配信基盤が、それぞれの機能に必要な情報を処理します。外部サービスに送信された情報には、各提供元の取り扱いも適用されます。
          </p>
        </section>

        <section aria-labelledby="retention">
          <h2 id="retention">6. 保存と削除</h2>
          <p>
            ローカルの設定・接続情報は、MacやChromeの専用プロファイルに保存されます。設定変更、接続の更新やセッション終了などに応じて内容が更新されますが、拡張機能やアプリの削除だけで、Macアプリの設定、CLIの履歴、外部サービスに送信済みの情報がすべて削除されるとは限りません。
          </p>
          <p>
            CLIの履歴や送信先サービス上のデータは、各サービスの設定・削除手順に従って管理してください。診断メタデータにはPostHogプロジェクトの保持設定が適用されます。ローカルデータの削除手順、診断情報の保持や削除については、下記窓口にお問い合わせください。診断イベントには利用者の識別情報を付与していないため、個別イベントの特定に発生日時やエラーコード等が必要な場合があります。
          </p>
        </section>

        <section aria-labelledby="contact">
          <h2 id="contact">7. お問い合わせと変更</h2>
          <p>
            本ポリシーやデータの取り扱いに関するお問い合わせは、<a href="https://nowly.co.jp/ja/contact">合同会社nowlyのお問い合わせフォーム</a>をご利用ください。本文にNoscratchに関するお問い合わせであることを記載し、会話本文・パスワード・APIキー等の秘密情報は送らないでください。
          </p>
          <p>
            取り扱いを変更する場合は、本ページと必要に応じた製品内の案内を更新します。
          </p>
        </section>
      </main>
      <footer>
        <a className="wordmark" href="/">Noscratch</a>
        <a href="https://nowly.co.jp/ja">合同会社nowly ↗</a>
        <small>© {new Date().getFullYear()} nowly</small>
      </footer>
    </>
  );
}
