// 英語発音辞書（/eigo/）のデータを返す。
//
// GET /api/eigo?q=<英単語・フレーズ・日本語>
//
// 1. ネイティブの録音：Wiktionary の録音（Free Dictionary API 経由）と
//    Wikimedia Commons の「En-us-単語.ogg / En-uk-単語.ogg」を探す。
//    どちらも実際のネイティブ話者が録音した音声（ライセンスは CC BY-SA など）。
// 2. 日本語の意味・発音記号・発音のコツ：Claude API で作る。
//    キーは Vercel の環境変数 ANTHROPIC_API_KEY から読む（無ければ英語の定義だけ返す）。
//    モデルは EIGO_MODEL で変えられる（既定 claude-opus-5-5）。
//
// 同じ語の結果は Vercel の CDN に1週間キャッシュさせ、API の利用料を抑える。
// 置き場所はリポジトリの根っこの api/（identify.mjs と同じ理由）。

const FREE_DICT = 'https://api.dictionaryapi.dev/api/v2/entries/en/';
const COMMONS = 'https://commons.wikimedia.org/w/api.php';
const ANTHROPIC = 'https://api.anthropic.com/v1/messages';
const UA = 'Eigo-Hatsuon/1.0 (English pronunciation lookup)';
const MAX_Q = 100;
const ACCENTS = ['us', 'uk', 'au', 'ca', 'nz', 'ie'];

async function fetchJson(url, ms = 5000) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA } });
    clearTimeout(timer);
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

const isEnglish = (s) => /^[A-Za-z][A-Za-z '\-.]*$/.test(s);

// Free Dictionary API：Wiktionary の録音と英語の定義
async function fromFreeDict(word) {
  const data = await fetchJson(FREE_DICT + encodeURIComponent(word.toLowerCase()));
  const out = { recordings: [], english: [], ipa: '' };
  if (!Array.isArray(data)) return out;
  const seen = new Set();
  for (const entry of data) {
    if (!out.ipa && entry.phonetic) out.ipa = entry.phonetic;
    for (const p of entry.phonetics || []) {
      if (!p.audio || seen.has(p.audio) || !p.audio.startsWith('https://')) continue;
      seen.add(p.audio);
      const m = p.audio.match(/-([a-z]{2})\.mp3$/i);
      const accent = m && ACCENTS.includes(m[1].toLowerCase()) ? m[1].toLowerCase() : 'other';
      out.recordings.push({
        accent,
        url: p.audio,
        type: 'audio/mpeg',
        ipa: p.text || '',
        source: 'Wiktionary / Wikimedia Commons',
        sourceUrl: typeof p.sourceUrl === 'string' && p.sourceUrl.startsWith('https://') ? p.sourceUrl : '',
        license: p.license?.name || '',
      });
    }
    for (const m of entry.meanings || []) {
      const defs = (m.definitions || []).slice(0, 3).map((d) => ({ en: d.definition || '', example: d.example || '' }));
      if (defs.length) out.english.push({ pos: m.partOfSpeech || '', defs });
    }
  }
  out.english = out.english.slice(0, 6);
  return out;
}

// Wikimedia Commons：En-us-<word>.ogg / En-uk-<word>.ogg を直接探す（MP3変換版があればそれを使う）
async function fromCommons(word, want) {
  if (!want.length) return [];
  const titles = want.map((a) => `File:En-${a}-${word}.ogg`).join('|');
  const url = `${COMMONS}?action=query&format=json&formatversion=2&prop=videoinfo&viprop=url|derivatives&titles=${encodeURIComponent(titles)}`;
  const data = await fetchJson(url);
  const out = [];
  for (const page of data?.query?.pages || []) {
    if (page.missing || !page.videoinfo?.[0]) continue;
    const info = page.videoinfo[0];
    const m = String(page.title).match(/^File:En-([a-z]{2})-/i);
    const accent = m ? m[1].toLowerCase() : 'other';
    const mp3 = (info.derivatives || []).find((d) => String(d.type || '').startsWith('audio/mpeg'));
    const src = mp3?.src || info.url;
    if (!src || !String(src).startsWith('https://')) continue;
    out.push({
      accent,
      url: src,
      type: mp3 ? 'audio/mpeg' : 'audio/ogg',
      ipa: '',
      source: 'Wikimedia Commons',
      sourceUrl: info.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title)}`,
      license: '',
    });
  }
  return out;
}

async function findRecordings(word) {
  const w = word.trim();
  if (!isEnglish(w)) return { recordings: [], english: [], ipa: '' };
  const fd = await fromFreeDict(w);
  // Free Dictionary に無い訛りだけ Commons で探す（同じ録音の重複を避ける）
  const have = new Set(fd.recordings.map((r) => r.accent));
  const want = ['us', 'uk'].filter((a) => !have.has(a));
  const lower = w.toLowerCase();
  let extra = await fromCommons(lower, want);
  if (!extra.length && lower !== w) extra = await fromCommons(w, want);
  const order = (a) => { const i = ['us', 'uk', 'au', 'ca', 'nz', 'ie'].indexOf(a); return i < 0 ? 9 : i; };
  const recordings = [...fd.recordings, ...extra].sort((a, b) => order(a.accent) - order(b.accent));
  return { recordings, english: fd.english, ipa: fd.ipa };
}

// ---------- Claude：日本語の辞書項目 ----------

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headword', 'corrected_from', 'stress', 'ipa_us', 'ipa_uk', 'pron_note', 'senses', 'tips', 'related'],
  properties: {
    headword: { type: 'string' },
    corrected_from: { type: 'string' },
    stress: { type: 'string' },
    ipa_us: { type: 'string' },
    ipa_uk: { type: 'string' },
    pron_note: { type: 'string' },
    senses: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['pos', 'ipa_us', 'ja', 'en', 'example', 'example_ja'],
        properties: {
          pos: { type: 'string' },
          ipa_us: { type: 'string' },
          ja: { type: 'string' },
          en: { type: 'string' },
          example: { type: 'string' },
          example_ja: { type: 'string' },
        },
      },
    },
    tips: { type: 'array', items: { type: 'string' } },
    related: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['en', 'ja'],
        properties: { en: { type: 'string' }, ja: { type: 'string' } },
      },
    },
  },
};

const SYSTEM = `あなたは英和辞典の編集者で、英語音声学の専門家です。日本語話者の学習者のために、入力を辞書項目にします。

- 入力が英単語・英語の句・熟語・文ならそれを見出し語にする。明らかな綴り間違いは正しい綴りに直し、corrected_from に元の入力を入れる（直していなければ空文字）。
- 入力が日本語なら、最も一般的な英訳を見出し語にする（corrected_from は空文字）。
- 発音記号(IPA)は標準的な辞書（Cambridge / Oxford / Merriam-Webster 系）の表記に従い、スラッシュで囲む。ipa_us は一般米語(General American)、ipa_uk は容認発音(RP)。句や文なら全体をつなげて表記し、音の連結・脱落も反映する。
- stress は音節を「·」で区切り、第一強勢の音節だけを大文字にする（例: pro·nun·ci·A·tion, take it for GRANT·ed）。
- 品詞によって発音が変わる語（record, present, read など）は senses ごとに ipa_us を入れ、pron_note で違いを説明する。それ以外の senses の ipa_us は空文字。
- senses は主要な意味を重要な順に2〜6個。pos は日本語の品詞名（名詞, 動詞, 形容詞, 副詞, 前置詞, 熟語, 句動詞, 間投詞 など）。ja は簡潔な日本語訳、en は短い英語の定義、example はアメリカ英語として自然な例文、example_ja はその和訳。
- tips はアメリカ英語の発音で日本語話者がつまずきやすい点を2〜4個、具体的に（強勢の位置、カタカナ英語との違い、r/l、th、母音の長さ、フラップTなど米音の特徴、つながる音）。強く読む部分を示すときだけ <b>…</b> を使ってよい。他のタグは使わない。
- related は関連語・派生語・よく一緒に使う表現を3〜6個。
- pron_note は綴りと発音のずれや注意点があれば1〜2文、なければ空文字。`;

async function fromClaude(q) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { entry: null, error: 'not_configured' };
  const model = process.env.EIGO_MODEL || 'claude-opus-5-5';
  // サーバー側フォールバック（安全分類器が断ったときに別モデルで再実行）は Opus / Sonnet / Fable のみ対応
  const canFallback = /^claude-(opus-5|sonnet-5-5|fable-5)/.test(model);
  const body = {
    model,
    max_tokens: 16000,
    system: SYSTEM,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: `入力: """${q}"""` }],
  };
  if (canFallback) body.fallbacks = 'default';
  const headers = {
    'content-type': 'application/json',
    'x-api-key': key,
    'anthropic-version': '2026-10-21',
  };
  if (canFallback) headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 55000);
    const r = await fetch(ANTHROPIC, { method: 'POST', signal: ctrl.signal, headers, body: JSON.stringify(body) });
    clearTimeout(timer);
    if (!r.ok) {
      const status = r.status;
      return { entry: null, error: status === 429 || status === 529 ? 'busy' : status === 401 ? 'bad_key' : 'api_error' };
    }
    const msg = await r.json();
    if (msg.stop_reason === 'refusal') return { entry: null, error: 'refused' };
    if (msg.stop_reason === 'max_tokens') return { entry: null, error: 'too_long' };
    const text = (msg.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    const entry = JSON.parse(text);
    if (!entry || typeof entry.headword !== 'string' || !entry.headword.trim()) return { entry: null, error: 'bad_output' };
    return { entry, error: '' };
  } catch {
    return { entry: null, error: 'api_error' };
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }
  // 他サイトのページから呼ばれるのを断る（利用料を勝手に使われないため。完全な防御ではない）
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    res.status(403).json({ error: 'forbidden' });
    return;
  }
  const q = String(req.query?.q ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_Q);
  if (!q) {
    res.status(400).json({ error: 'no_query' });
    return;
  }

  // 英語の入力なら録音探しと Claude を同時に走らせる
  const recP = isEnglish(q) ? findRecordings(q) : Promise.resolve(null);
  const [claude, firstRec] = await Promise.all([fromClaude(q), recP]);

  let headword = claude.entry?.headword?.trim() || q;
  let rec = firstRec;
  // 綴りを直した・日本語から英訳した場合は、見出し語で録音を探し直す
  // （元の入力の録音は見出し語と食い違うので使わない）
  if (!rec || headword.toLowerCase() !== q.toLowerCase()) rec = await findRecordings(headword);
  if (!claude.entry && !isEnglish(q)) headword = q;

  const result = {
    query: q,
    headword,
    entry: claude.entry,
    entryError: claude.error,
    recordings: rec?.recordings || [],
    english: rec?.english || [],
    ipa: rec?.ipa || '',
    tts: Boolean(process.env.GOOGLE_TTS_API_KEY),
  };

  // 意味が取れた結果だけ CDN に長く置く（設定前・失敗時の結果を固定しないため）
  res.setHeader('Cache-Control', claude.entry
    ? 'public, s-maxage=604800, stale-while-revalidate=86400'
    : 'no-store');
  res.status(200).json(result);
}
