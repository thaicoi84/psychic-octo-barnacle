// =========================================================================
// VERCEL SERVERLESS API: /api/tts (V6.5 - HARDENED LIVELY TTS)
// Thay thế giọng chậm rãi cũ bằng giọng trẻ trung, tươi sáng, rõ chữ (Việt & Anh)
// Biến môi trường cần có trên Vercel: GEMINI_API_KEY
// Tùy chọn:
//   - GEMINI_TTS_MODEL (mặc định: gemini-2.5-flash-preview-tts)
//   - ALLOWED_ORIGIN   (VD: https://ten-web.vercel.app; nếu bỏ trống sẽ tự chỉ cho phép cùng domain Vercel)
// =========================================================================

const DEFAULT_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts';
const FETCH_TIMEOUT_MS = 12000;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_REQ = 30;
const RATE_MAX_KEYS = 500;

const ALLOWED_VOICES = new Set([
  'Leda', 'Puck', 'Zephyr', 'Aoede', 'Kore', 'Fenrir', 'Charon', 'Orus', 'Autonoe', 'Callirrhoe'
]);

const STYLE_VOICE_MAP = {
  cheerful: 'Leda',
  energetic: 'Puck',
  warm: 'Aoede',
  english: 'Kore'
};

// In-memory sliding-window rate limiter (per warm serverless instance)
const ipHits = new Map();

function checkRateLimit(ip) {
  const now = Date.now();
  const key = String(ip || 'unknown').slice(0, 64);
  if (ipHits.size > RATE_MAX_KEYS) {
    for (const [k, arr] of ipHits.entries()) {
      const fresh = arr.filter(ts => (now - ts) < RATE_WINDOW_MS);
      if (fresh.length) ipHits.set(k, fresh);
      else ipHits.delete(k);
    }
  }
  const list = (ipHits.get(key) || []).filter(ts => (now - ts) < RATE_WINDOW_MS);
  if (list.length >= RATE_MAX_REQ) {
    ipHits.set(key, list);
    return false;
  }
  list.push(now);
  ipHits.set(key, list);
  return true;
}

function resolveAllowedOrigin(req) {
  const origin = String((req.headers && req.headers.origin) || '').trim();
  if (!origin) return ''; // Same-origin or non-browser request without Origin header

  const envList = String(process.env.ALLOWED_ORIGIN || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  if (envList.length) {
    return envList.includes(origin) ? origin : null;
  }

  // Mặc định: chỉ cho phép chính domain đang phục vụ (same-origin) hoặc localhost khi thử nghiệm
  const host = String((req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '').trim().toLowerCase();
  try {
    const u = new URL(origin);
    const oHost = u.host.toLowerCase();
    if (host && oHost === host) return origin;
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return origin;
  } catch (_) {
    return null;
  }
  return null;
}

function buildPrompt(text, style, lang, speedMode) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (lang === 'en') {
    if (speedMode === 'slow') {
      return `Read the following English sentence clearly and carefully at a slightly slower learner-friendly pace (about 0.85x), articulating final consonants sharply for a middle school student. Do not add extra words:\n"${clean}"`;
    }
    return `Read the following English text naturally with crisp, bright, clear standard English pronunciation at a lively conversational pace for a middle school student. Do not add extra words:\n"${clean}"`;
  }

  if (style === 'energetic') {
    return `Đọc câu tiếng Việt sau bằng giọng trẻ trung, sôi nổi, hào hứng, tốc độ nhanh nhẹn đầy năng lượng như MC đấu trường học tập cổ vũ học sinh lớp 6 (tuyệt đối không đọc chậm rãi hay kéo dài âm cuối, không thêm bớt chữ):\n"${clean}"`;
  }
  if (style === 'warm') {
    return `Đọc câu tiếng Việt sau bằng giọng nữ trẻ miền Bắc ấm áp, tươi sáng, tròn vành rõ chữ, nhịp độ tự nhiên gọn gàng (không đọc chậm chạp hay buồn ngủ, không thêm bớt chữ):\n"${clean}"`;
  }
  return `Đọc câu tiếng Việt sau bằng giọng nữ trẻ miền Bắc tươi vui, nhí nhảnh, thân thiện và nhanh nhẹn như chị gia sư trẻ đang khen ngợi học sinh lớp 6 (nhịp độ hoạt bát, dứt khoát, không lê thê, không thêm bớt chữ):\n"${clean}"`;
}

function pcm16ToWavBuffer(pcmBuf, sampleRate = 24000, numChannels = 1, bitsPerSample = 16) {
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = pcmBuf.length;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcmBuf]);
}

function extractPcmParams(mimeType) {
  const mStr = String(mimeType || '');
  const rateM = mStr.match(/rate=(\d+)/i);
  const chanM = mStr.match(/channels=(\d+)/i);
  const rate = rateM ? Math.min(96000, Math.max(8000, parseInt(rateM[1], 10) || 24000)) : 24000;
  const channels = chanM ? Math.min(2, Math.max(1, parseInt(chanM[1], 10) || 1)) : 1;
  return { rate, channels, bits: 16 };
}

module.exports = async function handler(req, res) {
  const allowedOrigin = resolveAllowedOrigin(req);
  if (allowedOrigin === null) {
    return res.status(403).json({ ok: false, error: 'Origin không được phép truy cập /api/tts.' });
  }
  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();

  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      ok: true,
      configured: !!apiKey,
      model: DEFAULT_MODEL,
      version: '6.5-hardened-tts'
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  if (!apiKey) {
    return res.status(503).json({ ok: false, error: 'Chưa cấu hình GEMINI_API_KEY trên Vercel.' });
  }

  const clientIp = String((req.headers && req.headers['x-forwarded-for']) || (req.socket && req.socket.remoteAddress) || 'unknown')
    .split(',')[0]
    .trim();
  if (!checkRateLimit(clientIp)) {
    return res.status(429).json({ ok: false, error: 'Bạn thao tác đọc quá nhanh. Vui lòng chờ vài giây rồi thử lại.' });
  }

  // Parse JSON body riêng để trả HTTP 400 nếu client gửi JSON hỏng
  let body = {};
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ ok: false, error: 'Dữ liệu JSON không hợp lệ.' });
    }
  } catch (_) {
    return res.status(400).json({ ok: false, error: 'Định dạng JSON đầu vào không hợp lệ.' });
  }

  const rawText = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 420);
  if (!rawText) {
    return res.status(400).json({ ok: false, error: 'Thiếu nội dung văn bản cần đọc.' });
  }

  const lang = body.lang === 'en' ? 'en' : 'vi';
  const speedMode = body.speedMode === 'slow' ? 'slow' : 'normal';
  const style = ['warm', 'cheerful', 'energetic'].includes(body.style) ? body.style : 'cheerful';

  let voiceName = String(body.voiceName || '').trim();
  if (!ALLOWED_VOICES.has(voiceName)) {
    voiceName = lang === 'en' ? STYLE_VOICE_MAP.english : (STYLE_VOICE_MAP[style] || 'Leda');
  }

  const promptText = buildPrompt(rawText, style, lang, speedMode);
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(DEFAULT_MODEL)}:generateContent`;

  const payload = {
    contents: [{ parts: [{ text: promptText }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: voiceName
          }
        }
      }
    }
  };

  const ac = new AbortController();
  const timeoutId = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);

  try {
    const gRes = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(payload),
      signal: ac.signal
    });

    if (!gRes.ok) {
      const errTxt = await gRes.text().catch(() => '');
      console.error('[api/tts] Upstream error:', gRes.status, errTxt.slice(0, 300));
      return res.status(gRes.status === 429 ? 429 : 502).json({
        ok: false,
        error: gRes.status === 429
          ? 'Dịch vụ giọng đọc AI tạm hết lượt trong phút này, tự chuyển giọng dự phòng.'
          : 'Không thể tạo giọng đọc AI lúc này.'
      });
    }

    const data = await gRes.json();
    const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
    const audioPart = parts.find(p => p && p.inlineData && p.inlineData.data);
    if (!audioPart) {
      return res.status(502).json({ ok: false, error: 'Gemini TTS không trả về dữ liệu âm thanh.' });
    }

    const mime = String(audioPart.inlineData.mimeType || 'audio/L16;rate=24000');
    const rawBuf = Buffer.from(audioPart.inlineData.data, 'base64');

    let outBuf = rawBuf;
    let outMime = mime;
    if (/audio\/l16|audio\/pcm/i.test(mime)) {
      const pcm = extractPcmParams(mime);
      outBuf = pcm16ToWavBuffer(rawBuf, pcm.rate, pcm.channels, pcm.bits);
      outMime = 'audio/wav';
    }

    res.setHeader('Content-Type', outMime);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(outBuf);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return res.status(504).json({ ok: false, error: 'Hết thời gian chờ dịch vụ giọng đọc AI.' });
    }
    console.error('[api/tts] Internal error:', err);
    return res.status(500).json({ ok: false, error: 'Lỗi máy chủ khi xử lý giọng đọc.' });
  } finally {
    clearTimeout(timeoutId);
  }
};
