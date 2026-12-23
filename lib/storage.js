// 設定の保存・読込ヘルパー。すべて chrome.storage.local に格納する。
// APIキーを含むため同期(sync)ではなくローカルに保持する。

const STORE_KEY = 'aiAdvisorSettings';

/** 既定設定。初回起動時やキー欠落時のフォールバックに使う。 */
export const DEFAULT_SETTINGS = {
  ai: {
    provider: 'openai',                       // 'openai' | 'anthropic' | 'gemini' | 'custom'
    apiKey: '',
    baseUrl: 'https://api.openai.com/v1',     // openai / custom 用
    model: 'gpt-6-luna',                      // openai / custom 用
    anthropicModel: 'claude-sonnet-5-6',      // anthropic 用
    geminiModel: 'gemini-3.5-flash-lite',     // gemini 用
    temperature: 0,                           // 決定性を高めるため既定0
  },
  // AIがチャット経由で注入した表示変更を自動保存する既定範囲。
  memory: {
    defaultScope: 'page', // 'page' | 'domain' | 'all'
  },
  // 記録済みワークフローの自動実行設定。
  workflow: {
    allowIrreversibleClicks: false,
  },
  // 判断AI(System One)。ワークフロー実行中の曖昧な候補選択だけを担う(チャット/verbs 生成は ai = LLM のまま)。
  // provider:'jev' + apiKey / 'clef' + 宛先 / 'eg2' で有効。選んだ候補の確率が minConfidence 未満なら手順を保留して人間に確認する。
  judge: {
    provider: 'llm',                          // 'llm' | 'jev' | 'clef' | 'eg2'
    fallback: '',                             // 主が答えられない(エラー・タイムアウト)時に聞く予備: '' | 'jev' | 'clef' | 'eg2'
    apiKey: '',                               // TypeSafe API キー(秘密。local のみ)
    baseUrl: 'https://api.typesafe.ai/v1',
    model: 'jev-latest',                      // しきい値を較正したら jev-<version> で固定する
    minConfidence: 0.7,
    // Cloudflare Clef (Workers AI)。clefEndpoint(Worker プロキシ)優先、無ければ アカウントID + トークンで REST。
    clefAccountId: '',
    clefApiKey: '',                           // Workers AI トークン / プロキシキー(秘密。local のみ)
    clefEndpoint: '',
    clefModel: 'clef',                        // 'clef' (27B) | 'clef-flash' (9B)
  },
  // 拡張UIの表示言語。既定は 'auto'(ブラウザ言語に追従、非対応は英語)。
  // サイドパネルから具体言語を選ぶと、その値が保存され以後優先される。
  ui: {
    language: 'auto', // 'auto' | 'en' | 'ko' | 'ja' | 'zh'
    theme: 'system',  // 'system' | 'light' | 'dark'
  },
  // ページフィードバックの常駐デーモン(Phase 1b)。有効時はお描き画像を WebSocket で push する
  // (無効/未到達時は chrome.downloads にフォールバック)。トークンはデーモン起動時の表示を貼る。
  daemon: {
    enabled: false,
    url: 'ws://127.0.0.1:8765/ws',
    token: '',
    // 保存先フォルダ。空欄なら OS の既定ダウンロードフォルダ。daemon 有効時はこの値を
    // WebSocket push で daemon に伝え、daemon が <saveDir>/ai-inbox を inbox に採用する。
    saveDir: '',
  },
  // メモ／お描きを保存操作なしでローカル daemon へ自動送信する。daemon の有効化
  // (daemon.enabled) が唯一のスイッチ（旧 autoSync トグルは廃止し daemon.enabled に一本化）。
  // (旧名 visualFeedback から改名。getSettings が旧キーを移行する)
  pageFeedback: {
    autoSyncDebounceMs: 1800,
  },
  // ローカル推論エンジン (EmbeddingGemma 2 / eg2-cli) 連携設定。
  // 有効時は要素の類似度判定や高速ゴール判定にローカル 270m/440m モデルを利用する。
  eg2: {
    enabled: false,
    url: 'http://127.0.0.1:38765',
    // url の既定値の世代。2 = 38765。これを持たない保存値は旧既定の時代に保存されたもの。
    urlVersion: 2,
    model: '440m',
  },
  // 記憶済みURL/拡張を有効化するサイトのルール一覧
  sites: [
    // 例) { id, label, matchType:'page'|'domain'|'prefix'|'regex'|'all', pattern, enabled, learned }
  ],
  // ルールID -> 仕込むアクション配列(動詞レシピ)。ページ有効化時に毎回適用する。
  recipes: {},
};

// eg2 の旧既定ポート。デーモン既定ポート (8765) と衝突していたため 38765 へ移った。
const LEGACY_EG2_URL = 'http://127.0.0.1:8765';

/**
 * 保存済み eg2 設定を既定値で補完して読む。旧既定の時代 (urlVersion なし) に 8765 のまま
 * 保存された URL だけを新既定へ移す。以後の保存は urlVersion を持つので、利用者が明示的に
 * 8765 を選んだ場合は書き換えない。
 */
export function migrateEg2(stored) {
  stored ??= {};
  const eg2 = { ...DEFAULT_SETTINGS.eg2, ...stored };
  return stored.urlVersion === undefined && stored.url === LEGACY_EG2_URL
    ? { ...eg2, url: DEFAULT_SETTINGS.eg2.url }
    : eg2;
}

// 提供元が終了日を告知した OpenAI モデルと、公式に案内されている後継。
// 旧既定の gpt-4o-mini と、手で選ばれうる同世代は 2027-01-14 に停止する(gpt-5-nano は 2026-12-11 に停止済み): https://developers.openai.com/api/docs/deprecations
const RETIRED_OPENAI_MODELS = Object.fromEntries(
  [
    'gpt-4o-mini', 'gpt-4o-mini-2024-07-18',
    'gpt-4o', 'gpt-4o-2024-08-06', 'gpt-4o-2024-11-20',
    'gpt-4.1', 'gpt-4.1-2025-04-14', 'gpt-4.1-mini', 'gpt-4.1-mini-2025-04-14',
    'gpt-5-nano', 'gpt-5-nano-2025-08-07',
  ].map((id) => [id, 'gpt-6-luna'])
);

/**
 * 保存済み ai 設定を既定値で補完して読む。設定画面は既定のモデル名ごと保存するため、既定を変えるだけでは
 * 既存の利用者に届かない。停止するモデルが OpenAI 本家に向いているときだけ後継へ移す
 * (custom や独自 baseUrl の同名モデルは提供元が違うので触らない)。
 */
export function migrateAi(stored) {
  const ai = { ...DEFAULT_SETTINGS.ai, ...(stored || {}) };
  const onOpenAI = ai.provider === 'openai' && String(ai.baseUrl || '').startsWith(DEFAULT_SETTINGS.ai.baseUrl);
  const successor = Object.hasOwn(RETIRED_OPENAI_MODELS, ai.model) ? RETIRED_OPENAI_MODELS[ai.model] : '';
  return onOpenAI && successor ? { ...ai, model: successor } : ai;
}

/** 設定全体を取得する(欠落キーは既定値で補完)。 */
export async function getSettings() {
  const raw = await chrome.storage.local.get(STORE_KEY);
  const stored = raw[STORE_KEY] || {};
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    ai: migrateAi(stored.ai),
    memory: { ...DEFAULT_SETTINGS.memory, ...(stored.memory || {}) },
    workflow: { ...DEFAULT_SETTINGS.workflow, ...(stored.workflow || {}) },
    judge: { ...DEFAULT_SETTINGS.judge, ...(stored.judge || {}) },
    ui: { ...DEFAULT_SETTINGS.ui, ...(stored.ui || {}) },
    daemon: { ...DEFAULT_SETTINGS.daemon, ...(stored.daemon || {}) },
    eg2: migrateEg2(stored.eg2),
    // 旧キー visualFeedback で保存された設定を新キー pageFeedback へ移行して読む。
    pageFeedback: { ...DEFAULT_SETTINGS.pageFeedback, ...(stored.pageFeedback || stored.visualFeedback || {}) },
    sites: Array.isArray(stored.sites) ? stored.sites : [],
    recipes: stored.recipes && typeof stored.recipes === 'object' ? stored.recipes : {},
  };
}

/** 自動送信(メモの text-only / お描きの画像)の前提が揃っているか。daemon の有効化
 *  (enabled+url+token)を唯一のスイッチにする（旧 pageFeedback.autoSync トグルは廃止）。
 *  service-worker(自動送信ゲート)と sidepanel(UI 文脈適応)で共有する。 */
export function isAutoSyncReady(settings) {
  const d = settings?.daemon || {};
  return Boolean(d.enabled && d.url && d.token);
}

/** 設定全体を保存する。 */
export async function saveSettings(settings) {
  await chrome.storage.local.set({ [STORE_KEY]: settings });
}

/** 部分更新して保存する。 */
export async function patchSettings(patch) {
  const cur = await getSettings();
  const next = {
    ...cur,
    ...patch,
    ai: { ...cur.ai, ...(patch.ai || {}) },
    memory: { ...cur.memory, ...(patch.memory || {}) },
    workflow: { ...cur.workflow, ...(patch.workflow || {}) },
    judge: { ...cur.judge, ...(patch.judge || {}) },
    ui: { ...cur.ui, ...(patch.ui || {}) },
    daemon: { ...cur.daemon, ...(patch.daemon || {}) },
    eg2: { ...cur.eg2, ...(patch.eg2 || {}) },
    pageFeedback: { ...cur.pageFeedback, ...(patch.pageFeedback || {}) },
    sites: patch.sites ?? cur.sites,
    recipes: patch.recipes ?? cur.recipes,
  };
  await saveSettings(next);
  return next;
}

/** 変更を購読する(options/sidepanel間の同期用)。 */
export function onSettingsChanged(callback) {
  const listener = (changes, area) => {
    if (area === 'local' && changes[STORE_KEY]) {
      callback(changes[STORE_KEY].newValue);
    }
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
