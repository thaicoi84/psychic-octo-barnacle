// api/publish.js — Vercel Serverless Function đẩy tự động exam-bank.json lên GitHub (Miễn phí 100% trên Vercel Hobby)
// Đặt file này trong thư mục: api/publish.js trên kho GitHub cùng cấp với index.html
// Cấu hình biến môi trường trên Vercel:
//   - GITHUB_TOKEN (Bắt buộc): Fine-grained Personal Access Token có quyền Contents: Read and write cho kho đề thi
//   - GITHUB_OWNER (Tùy chọn, mặc định: thaicoi84)
//   - GITHUB_REPO  (Tùy chọn, mặc định: psychic-octo-barnacle)
//   - GITHUB_BRANCH (Tùy chọn, mặc định: main)
//   - GITHUB_FILE_PATH (Tùy chọn, mặc định: exam-bank.json)
//   - TEACHER_PUBLISH_KEY (Tùy chọn, mặc định: 009119 — khớp mật khẩu Giáo viên trên web)

const DEFAULT_OWNER = (process.env.GITHUB_OWNER || 'thaicoi84').trim();
const DEFAULT_REPO = (process.env.GITHUB_REPO || 'psychic-octo-barnacle').trim();
const DEFAULT_BRANCH = (process.env.GITHUB_BRANCH || 'main').trim();
const DEFAULT_PATH = (process.env.GITHUB_FILE_PATH || 'exam-bank.json').trim().replace(/^\/+/, '');
const EXPECTED_PASS = (process.env.TEACHER_PUBLISH_KEY || '009119').trim();

function getGithubToken() {
  return (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
}

function canonicalId(exam, fallbackIdx) {
  if (!exam) return 'exam_' + fallbackIdx;
  if (exam.sharedOriginalId) return String(exam.sharedOriginalId).trim();
  return String(exam.id || ('exam_' + fallbackIdx)).replace(/^shared_netlify_/, '').trim();
}

function cleanExamForPublish(exam, idx) {
  const copy = { ...exam };
  copy.id = canonicalId(exam, idx);
  copy.name = String(copy.name || ('Đề thi ' + (idx + 1)));
  copy.t = Number(copy.t) || Date.now();
  copy.n = Number(copy.n) || (Array.isArray(copy.questions) ? copy.questions.length : 0);
  delete copy.sharedSource;
  delete copy.sharedOriginalId;
  return copy;
}

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'thithu-vercel-publisher',
    'Content-Type': 'application/json'
  };
}

async function fetchRemoteFile(token, owner, repo, filePath, branch, needContent) {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, { method: 'GET', headers: ghHeaders(token) });

  if (res.status === 404) {
    return { exists: false, sha: null, pack: null };
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`GitHub GET lỗi HTTP ${res.status}: ${errText.slice(0, 220)}`);
    err.status = res.status;
    throw err;
  }

  const meta = await res.json();
  const sha = meta && meta.sha ? String(meta.sha) : null;
  let pack = null;

  if (needContent && sha) {
    try {
      let rawStr = '';
      if (meta && typeof meta.content === 'string' && meta.content.trim()) {
        rawStr = Buffer.from(meta.content.replace(/\n/g, ''), 'base64').toString('utf8');
      } else {
        // File lớn hơn 1 MB: đọc trực tiếp qua Git Blobs API
        const blobUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(sha)}`;
        const blobRes = await fetch(blobUrl, { method: 'GET', headers: ghHeaders(token) });
        if (blobRes.ok) {
          const blobJson = await blobRes.json();
          if (blobJson && typeof blobJson.content === 'string') {
            rawStr = Buffer.from(blobJson.content.replace(/\n/g, ''), 'base64').toString('utf8');
          }
        }
      }
      if (rawStr) {
        pack = JSON.parse(rawStr);
      }
    } catch (_) {
      pack = null;
    }
  }

  return { exists: true, sha, pack };
}

function mergePacks(incomingPack, remotePack, mergeWithRemote, deletedIds) {
  const deletedSet = new Set(
    (Array.isArray(deletedIds) ? deletedIds : []).map(x => String(x || '').replace(/^shared_netlify_/, '').trim()).filter(Boolean)
  );

  const incomingClean = (incomingPack.exams || [])
    .filter(e => e && Array.isArray(e.questions) && e.questions.length > 0)
    .map((e, i) => cleanExamForPublish(e, i));

  const incomingMap = new Map();
  for (const e of incomingClean) {
    incomingMap.set(e.id, e);
  }

  let keptRemoteCount = 0;
  let updatedCount = 0;
  let addedCount = 0;
  const mergedList = [];
  const seenIds = new Set();

  if (mergeWithRemote && remotePack && Array.isArray(remotePack.exams)) {
    const remoteMap = new Map();
    for (let i = 0; i < remotePack.exams.length; i++) {
      const re = remotePack.exams[i];
      if (!re || !Array.isArray(re.questions) || !re.questions.length) continue;
      const cleaned = cleanExamForPublish(re, i);
      remoteMap.set(cleaned.id, cleaned);
    }

    // 1. Đưa các đề mới / đã chỉnh sửa vào trước (ghi đè bản cũ cùng ID nếu có)
    for (const e of incomingClean) {
      if (seenIds.has(e.id)) continue;
      seenIds.add(e.id);
      mergedList.push(e);
      if (remoteMap.has(e.id)) updatedCount++;
      else addedCount++;
    }

    // 2. Giữ lại các đề đang có trên GitHub nếu giáo viên không xóa và không gửi bản thay thế
    for (const [rid, re] of remoteMap.entries()) {
      if (seenIds.has(rid) || deletedSet.has(rid)) continue;
      seenIds.add(rid);
      mergedList.push(re);
      keptRemoteCount++;
    }
  } else {
    for (const e of incomingClean) {
      if (seenIds.has(e.id)) continue;
      seenIds.add(e.id);
      mergedList.push(e);
    }
    addedCount = mergedList.length;
  }

  // Luôn sắp xếp đề mới nhất lên đầu để học sinh tự động nhận và mở ngay đề mới nhất
  mergedList.sort((a, b) => (Number(b.t) || 0) - (Number(a.t) || 0));

  // Giữ nguyên link Bảng xếp hạng Google Sheets & danh sách tài khoản học sinh nếu trên máy hiện tại đang trống
  const lbUrl = (typeof incomingPack.leaderboardUrl === 'string' && incomingPack.leaderboardUrl.trim())
    ? incomingPack.leaderboardUrl.trim()
    : (remotePack && typeof remotePack.leaderboardUrl === 'string' ? remotePack.leaderboardUrl.trim() : '');

  const studentAccounts = (Array.isArray(incomingPack.studentAccounts) && incomingPack.studentAccounts.length > 0)
    ? incomingPack.studentAccounts
    : (remotePack && Array.isArray(remotePack.studentAccounts) ? remotePack.studentAccounts : []);

  const finalPack = {
    format: 'thithu-exam-bank',
    version: 2,
    appName: incomingPack.appName || 'Phần mềm thi trắc nghiệm',
    exportedAt: new Date().toISOString(),
    examCount: mergedList.length,
    leaderboardUrl: lbUrl,
    studentAccounts,
    exams: mergedList
  };

  return { finalPack, addedCount, updatedCount, keptRemoteCount };
}

async function putFileToGithub(token, owner, repo, filePath, branch, contentBase64, sha, commitMessage) {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}`;
  const body = {
    message: commitMessage,
    content: contentBase64,
    branch
  };
  if (sha) body.sha = sha;

  const res = await fetch(url, {
    method: 'PUT',
    headers: ghHeaders(token),
    body: JSON.stringify(body)
  });

  const text = await res.text().catch(() => '');
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}

  return { ok: res.ok, status: res.status, json, text };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const token = getGithubToken();

  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      configured: Boolean(token),
      repo: `${DEFAULT_OWNER}/${DEFAULT_REPO}`,
      branch: DEFAULT_BRANCH,
      filePath: DEFAULT_PATH
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  if (!token) {
    return res.status(503).json({
      ok: false,
      code: 'MISSING_GITHUB_TOKEN',
      error: 'Chưa cấu hình biến môi trường GITHUB_TOKEN trên Vercel.'
    });
  }

  let body = req.body || {};
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (_) { body = {}; }
  }

  const teacherPass = String(body.teacherPass || '').trim();
  if (!teacherPass || teacherPass !== EXPECTED_PASS) {
    return res.status(401).json({
      ok: false,
      code: 'UNAUTHORIZED',
      error: 'Sai mật khẩu xác thực Giáo viên. Vui lòng đăng nhập lại quyền Giáo viên.'
    });
  }

  const pack = body.pack;
  if (!pack || pack.format !== 'thithu-exam-bank' || !Array.isArray(pack.exams)) {
    return res.status(400).json({
      ok: false,
      code: 'INVALID_PACK',
      error: 'Dữ liệu kho đề gửi lên không đúng định dạng exam-bank.json.'
    });
  }

  const mergeWithRemote = body.mergeWithRemote !== false;
  const deletedIds = Array.isArray(body.deletedIds) ? body.deletedIds : [];

  try {
    // Tối đa 2 lần thử nếu gặp lỗi 409 SHA conflict khi có 2 thao tác sát nhau
    for (let attempt = 0; attempt < 2; attempt++) {
      const remote = await fetchRemoteFile(token, DEFAULT_OWNER, DEFAULT_REPO, DEFAULT_PATH, DEFAULT_BRANCH, mergeWithRemote);
      const { finalPack, addedCount, updatedCount, keptRemoteCount } = mergePacks(pack, remote.pack, mergeWithRemote, deletedIds);

      if (!finalPack.exams.length) {
        return res.status(400).json({
          ok: false,
          code: 'EMPTY_BANK',
          error: 'Kho đề sau khi xử lý không có đề nào. Hủy đẩy để tránh làm trống kho đề của học sinh.'
        });
      }

      const jsonStr = JSON.stringify(finalPack);
      const buf = Buffer.from(jsonStr, 'utf8');
      const contentBase64 = buf.toString('base64');
      const commitMessage = `Cập nhật exam-bank.json (${finalPack.examCount} đề) từ giao diện Giáo viên`;

      const putRes = await putFileToGithub(token, DEFAULT_OWNER, DEFAULT_REPO, DEFAULT_PATH, DEFAULT_BRANCH, contentBase64, remote.sha, commitMessage);

      if (putRes.ok) {
        const commitSha = (putRes.json && putRes.json.commit && putRes.json.commit.sha) || '';
        const commitUrl = (putRes.json && putRes.json.commit && putRes.json.commit.html_url) || '';
        return res.status(200).json({
          ok: true,
          examCount: finalPack.examCount,
          addedCount,
          updatedCount,
          keptRemoteCount,
          sizeKB: Math.round((buf.length / 1024) * 10) / 10,
          exportedAt: finalPack.exportedAt,
          commitSha: commitSha.slice(0, 7),
          commitUrl,
          repo: `${DEFAULT_OWNER}/${DEFAULT_REPO}`,
          filePath: DEFAULT_PATH
        });
      }

      if (putRes.status === 409 && attempt === 0) {
        continue;
      }

      let friendlyErr = `GitHub từ chối ghi file (HTTP ${putRes.status}).`;
      if (putRes.status === 401) {
        friendlyErr = 'GITHUB_TOKEN không hợp lệ hoặc đã hết hạn. Hãy kiểm tra lại biến GITHUB_TOKEN trên Vercel.';
      } else if (putRes.status === 403) {
        friendlyErr = 'GITHUB_TOKEN thiếu quyền ghi (Contents: Read and write) cho kho ' + DEFAULT_OWNER + '/' + DEFAULT_REPO + '.';
      } else if (putRes.status === 404) {
        friendlyErr = 'Không tìm thấy kho GitHub ' + DEFAULT_OWNER + '/' + DEFAULT_REPO + ' (hoặc token chưa được cấp quyền truy cập kho này).';
      }

      return res.status(putRes.status || 502).json({
        ok: false,
        code: 'GITHUB_PUT_ERROR',
        status: putRes.status,
        error: friendlyErr,
        detail: (putRes.json && putRes.json.message) || putRes.text.slice(0, 220)
      });
    }
  } catch (err) {
    let msg = String(err && err.message ? err.message : err);
    if (err && err.status === 401) msg = 'GITHUB_TOKEN không hợp lệ hoặc đã hết hạn.';
    else if (err && err.status === 403) msg = 'GITHUB_TOKEN không có quyền đọc/ghi kho ' + DEFAULT_OWNER + '/' + DEFAULT_REPO + '.';
    return res.status(err && err.status ? err.status : 500).json({
      ok: false,
      code: 'SERVER_ERROR',
      error: msg
    });
  }
};
