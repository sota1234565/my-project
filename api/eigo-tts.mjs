// 英語発音辞書（/eigo/）の読み上げ音声。録音が無いフレーズや例文に使う。
//
// GET /api/eigo-tts?text=<英文>&accent=us|uk&voice=f|m&rate=0.7〜1.2  → MP3
//
// Google Cloud Text-to-Speech の高品質音声（Chirp 3 HD、使えなければ Neural2）で読む。
// accent=us は en-US（アメリカ英語）の音声を明示して指定するので、米音で読まれる。
// キーは Vercel の環境変数 GOOGLE_TTS_API_KEY から読む。無ければ 404 を返し、
// ページ側は端末の読み上げ音声で代用する。
// 同じ文の音声は CDN に1年キャッシュさせ、利用枠を節約する。

const ENDPOINT = 'https://texttospeech.googleapis.com/v1/text:synthesize';
const MAX_TEXT = 300;

const VOICES = {
  us: { lang: 'en-US', f: ['en-US-Chirp3-HD-Aoede', 'en-US-Neural2-F'], m: ['en-US-Chirp3-HD-Charon', 'en-US-Neural2-D'] },
  uk: { lang: 'en-GB', f: ['en-GB-Chirp3-HD-Aoede', 'en-GB-Neural2-A'], m: ['en-GB-Chirp3-HD-Charon', 'en-GB-Neural2-B'] },
};

async function synth(key, text, lang, name, rate) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(`${ENDPOINT}?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode: lang, name },
        audioConfig: { audioEncoding: 'MP3', speakingRate: rate },
      }),
    });
    if (!r.ok) return null;
    const data = await r.json();
    return data.audioContent ? Buffer.from(data.audioContent, 'base64') : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.status(405).end();
    return;
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    res.status(403).end();
    return;
  }
  const key = process.env.GOOGLE_TTS_API_KEY;
  if (!key) {
    res.status(404).json({ error: 'not_configured' });
    return;
  }
  const text = String(req.query?.text ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_TEXT);
  if (!text) {
    res.status(400).end();
    return;
  }
  const v = VOICES[req.query?.accent === 'uk' ? 'uk' : 'us'];
  const names = v[req.query?.voice === 'm' ? 'm' : 'f'];
  const rate = Math.min(1.2, Math.max(0.6, Number(req.query?.rate) || 1));

  let audio = null;
  for (const name of names) {
    audio = await synth(key, text, v.lang, name, rate);
    if (audio) break;
  }
  if (!audio) {
    res.status(502).json({ error: 'tts_failed' });
    return;
  }
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=31536000, immutable');
  res.status(200).send(audio);
}
