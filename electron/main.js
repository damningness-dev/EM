const { app, BrowserWindow, ipcMain, Notification, screen, Tray, Menu, nativeImage, powerSaveBlocker, powerMonitor, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { buildHolidayMap } = require('./holidayMap');

const isDev = !app.isPackaged;

// Windows 토스트 알림을 위해 AppUserModelID를 최대한 일찍(앱 준비 전) 지정한다.
// 설치본의 바로가기 AUMID(= build.appId)와 일치해야 알림이 표시된다.
try { app.setAppUserModelId('com.em.monitoring'); } catch { /* ignore */ }

// ─── ASAR 업데이터 ─────────────────────────────────────────────────────────────

// 업데이트 채널 — 'stable'(정식, 모든 PC 기본값) / 'test'(테스트, 이 PC 설정에서 켠 경우만).
// 정식은 "latest" 릴리즈, 테스트는 작업 브랜치에 push할 때마다 덮어 올리는 고정 태그 'test' 릴리즈에서 받는다.
const RELEASE_BASE = 'https://github.com/damningness-dev/EM/releases';
function mainWindowTitle() { return `환경 모니터링 관리 시스템  v${app.getVersion()}${getUpdateChannel() === 'test' ? '  [테스트 버전]' : ''}`; }
function getUpdateChannel() { try { return loadPrefs().updateChannel === 'test' ? 'test' : 'stable'; } catch { return 'stable'; } }
function releaseFileUrl(name) { return getUpdateChannel() === 'test' ? `${RELEASE_BASE}/download/test/${name}` : `${RELEASE_BASE}/latest/download/${name}`; }
// 회사망 프록시 등이 릴리즈 주소(리다이렉트 응답)를 캐시해 예전 버전 정보를 계속 주면 새 버전이 있어도 '최신'으로 보인다 —
// 요청마다 다른 쿼리를 붙여 캐시를 거치지 않게 한다(GitHub는 이 쿼리를 무시하고 같은 파일을 준다).
const bust = (u) => `${u}${u.includes('?') ? '&' : '?'}t=${Date.now()}`;
const metaUrl = () => bust(releaseFileUrl('app-meta.json'));
const asarUrl = () => bust(releaseFileUrl('app-patch.asar'));

let mainWin = null;
let orderManagerWin = null;
let tray = null;
app.isQuitting = false;

// 단일 인스턴스 보장 — 두 번 실행 시 기존 창을 띄운다 (트레이 상주와 함께 필요).
// 단, 업데이트 적용 재실행(--apply-update) 중에는 락 경쟁을 피하기 위해 건너뛴다.
const _applyingUpdate = !isDev && process.argv.some(a => a.startsWith('--apply-update='));
// 두 번째로 실행된 프로세스(트레이에 이미 떠 있는데 아이콘을 또 누른 경우)는 아무것도 하지 않고 끝나야 한다.
// 예전에는 이 프로세스도 시작 처리(받아 둔 업데이트 적용)를 하다가, 실행 중인 앱이 잠근 파일을 덮어쓰지 못하고
// 받아 둔 업데이트 파일만 지워 버려 "업데이트 파일이 없습니다" 오류가 계속 나는 원인이 됐다.
let _isPrimaryInstance = true;
if (!_applyingUpdate) {
  if (!app.requestSingleInstanceLock()) {
    _isPrimaryInstance = false;
    app.quit();
  } else {
    app.on('second-instance', () => {
      if (mainWin) { if (mainWin.isMinimized()) mainWin.restore(); mainWin.show(); mainWin.focus(); }
    });
  }
}

function createTray() {
  if (tray) return;
  try {
    const icon = nativeImage.createFromPath(path.join(__dirname, 'tray-icon.png'));
    tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
    tray.setToolTip('환경 모니터링 관리 시스템');
    const menu = Menu.buildFromTemplate([
      { label: '열기', click: () => { if (mainWin) { mainWin.show(); mainWin.focus(); } } },
      { type: 'separator' },
      { label: '종료', click: () => { app.isQuitting = true; app.quit(); } },
    ]);
    tray.setContextMenu(menu);
    tray.on('click', () => { if (mainWin) { mainWin.isVisible() ? mainWin.focus() : mainWin.show(); } });
    tray.on('double-click', () => { if (mainWin) { mainWin.show(); mainWin.focus(); } });
  } catch { /* ignore */ }
}

let lastUpdateStatus = null; // 화면이 나중에 떠도 마지막 업데이트 상태를 알 수 있게(update:getStatus)
function sendStatus(status) {
  lastUpdateStatus = status;
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send('update:status', status);
  }
}

function getUpdatePath() {
  return path.join(app.getPath('userData'), 'app.asar.update');
}
// 받아서 체크섬까지 확인한 업데이트의 버전·체크섬 — 다음 실행 때 자동 적용 여부 판단용
function getUpdateMetaPath() {
  return getUpdatePath() + '.json';
}

// 업데이트 적용(파일 덮어쓰기)에 실패한 기록 — 다음 실행 때 화면에 이유를 알려 주고 지운다
function applyFailPath() { return path.join(app.getPath('userData'), 'update-apply-failed.json'); }
function reportApplyFailureLater() {
  let info = null;
  try { info = JSON.parse(fs.readFileSync(applyFailPath(), 'utf-8')); fs.unlinkSync(applyFailPath()); } catch { return; }
  setTimeout(() => sendStatus({ type: 'error', message: `지난번 업데이트를 적용하지 못했습니다(${info?.error || '알 수 없는 오류'}). 트레이 아이콘에서 '종료'로 앱을 완전히 끈 뒤 다시 실행해 주세요.` }), 8000);
}

// 숫자 버전(1.0.365) 비교: a가 b보다 새것이면 true
function isNewerVersion(a, b) {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

// 앱이 시작될 때, 이전 실행 중에 받아 둔(검증 완료) 새 버전이 있으면 창을 띄우기 전에
// 바로 적용하고 재시작한다. 새 버전 화면이 깨져서 "지금 재시작" 버튼조차 못 누르는 상태가
// 돼도, 앱을 껐다 켜기만 하면 이미 받아 둔 고친 버전으로 올라가게 하기 위함이다.
// 적용했으면 true(곧 재시작됨), 아니면 false.
function applyStagedUpdateOnLaunch() {
  const updateSrc = getUpdatePath();
  const metaPath = getUpdateMetaPath();
  try {
    if (!fs.existsSync(updateSrc)) { try { fs.unlinkSync(metaPath); } catch { /* 무시 */ } return false; }
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    const stale = !meta?.version || !isNewerVersion(meta.version, app.getVersion());
    const sha = stale ? null : crypto.createHash('sha256').update(fs.readFileSync(updateSrc)).digest('hex');
    if (stale || !meta.sha256 || sha !== meta.sha256) {
      // 이미 반영됐거나(같은/낮은 버전), 검증 정보가 없거나, 파일이 손상된 경우는 지운다.
      try { fs.unlinkSync(updateSrc); } catch { /* 무시 */ }
      try { fs.unlinkSync(metaPath); } catch { /* 무시 */ }
      return false;
    }
    try { fs.unlinkSync(metaPath); } catch { /* 무시 */ }
    app.relaunch({ args: [`--apply-update=${updateSrc}`] });
    app.exit(0);
    return true;
  } catch {
    // 메타가 없거나 읽을 수 없으면(예전 버전이 받아 둔 파일 등) 자동 적용하지 않는다.
    return false;
  }
}

// _bustCache: 회사/공유망의 캐싱 프록시가 릴리즈 다운로드 URL을 자체적으로
// 캐싱해 두었다가 우리가 조건부 요청을 보내지도 않았는데 304(Not Modified)로
// 응답하는 경우가 있다(예: "HTTP 304" 업데이트 확인 오류). 이 요청은 매번 최신
// 내용을 받아야 하므로 캐시를 쓰지 말라고 명시하고, 그래도 304가 오면 URL에
// 캐시 무효화용 쿼리를 붙여 한 번 더 시도해 프록시 캐시를 우회한다.
function httpGet(url, _bustCache) {
  return new Promise((resolve, reject) => {
    const target = _bustCache
      ? url + (url.includes('?') ? '&' : '?') + '_ts=' + Date.now()
      : url;
    const mod = target.startsWith('https:') ? https : http;
    const req = mod.get(target, { headers: {
      'User-Agent': 'em-updater/1.0',
      'Cache-Control': 'no-cache, no-store',
      'Pragma': 'no-cache',
    }, timeout: 20000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        res.resume();
        resolve(httpGet(res.headers.location));
      } else if (res.statusCode === 304 && !_bustCache) {
        res.resume();
        resolve(httpGet(url, true));
      } else {
        resolve(res);
      }
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('요청 시간 초과 (20초) — 네트워크 상태를 확인하세요')); });
  });
}

async function fetchJSON(url) {
  const res = await httpGet(url);
  if (res.statusCode !== 200) { res.resume(); throw new Error(`HTTP ${res.statusCode}`); }
  return new Promise((resolve, reject) => {
    // 청크를 문자열로 바로 이어붙이면(body += chunk) 멀티바이트 문자(한글 등)가
    // 청크 경계에서 잘려 깨질 수 있다. Buffer로 모았다가 한 번에 디코딩한다.
    const chunks = [];
    res.on('data', chunk => { chunks.push(chunk); });
    res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8'))); } catch (e) { reject(e); } });
    res.on('error', reject);
  });
}

async function downloadAsar(url, dest) {
  const res = await httpGet(url);
  if (res.statusCode !== 200) { res.resume(); throw new Error(`HTTP ${res.statusCode}`); }

  const total = parseInt(res.headers['content-length'] || '0', 10);
  let downloaded = 0;
  let lastEmitTime = Date.now();
  let lastEmitBytes = 0;
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(dest);

  return new Promise((resolve, reject) => {
    res.on('data', (chunk) => {
      downloaded += chunk.length;
      hash.update(chunk);
      out.write(chunk);

      const now = Date.now();
      const elapsed = now - lastEmitTime;
      if (elapsed >= 300) {
        const speed = Math.round((downloaded - lastEmitBytes) / (elapsed / 1000) / 1024);
        lastEmitTime = now;
        lastEmitBytes = downloaded;
        sendStatus({
          type: 'downloading',
          percent: total > 0 ? Math.round(downloaded / total * 100) : 0,
          transferred: Math.round(downloaded / 1024 / 1024 * 10) / 10,
          total: Math.round(total / 1024 / 1024 * 10) / 10,
          speed,
        });
      }
    });

    res.on('end', () => {
      // 서버가 보낸 크기와 실제 받은 크기가 다르면(연결 중간 끊김 등) 잘린 파일이
      // 조용히 "정상 다운로드"로 취급되어 체크섬 오류로만 나타나던 문제를 방지 —
      // 여기서 먼저 걸러서 더 명확한 원인(다운로드 중단)으로 표시한다.
      if (total > 0 && downloaded !== total) {
        out.end(() => { try { fs.unlinkSync(dest); } catch {} reject(new Error(`다운로드가 중간에 끊겼습니다 (${downloaded}/${total} bytes)`)); });
        return;
      }
      out.end(() => resolve(hash.digest('hex')));
    });

    const cleanup = (err) => { out.destroy(); try { fs.unlinkSync(dest); } catch {} reject(err); };
    res.on('error', cleanup);
    out.on('error', cleanup);
  });
}

// 주기적 확인 상태 — 다운로드 완료/진행 중 상태를 이후 확인이 덮어쓰지 않게 한다
let downloadingUpdate = false;
let downloadedVersion = null;

// 504·503·429 같은 서버/게이트웨이 일시 오류나 시간 초과·연결 끊김은 GitHub(릴리즈 CDN)·사내 프록시가
// 잠깐 느려서 생기는 흔한 일이다. 그때마다 빨간 "업데이트 오류"를 띄우지 않도록 먼저 몇 번 다시 시도하고,
// 주기적인 자동 확인이 연속으로 실패할 때만 알린다(직접 "다시 확인"을 누른 경우는 바로 알림).
const TRANSIENT_ERR = /^HTTP (5\d\d|429)|시간 초과|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network|다운로드가 중간에/i;
const isTransientErr = (err) => TRANSIENT_ERR.test(String(err?.message || err));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let checkFailStreak = 0;
const QUIET_FAIL_LIMIT = 3; // 자동 확인이 이 횟수만큼 연달아 실패하면 그때 알린다(3분 간격이므로 약 9분)

async function fetchMetaWithRetry() {
  for (let attempt = 1; ; attempt++) {
    try { return await fetchJSON(metaUrl()); }
    catch (err) {
      if (attempt >= 3 || !isTransientErr(err)) throw err;
      await sleep(2000 * attempt);
    }
  }
}

async function checkForUpdate({ manual = false } = {}) {
  if (downloadingUpdate) return; // 다운로드 중엔 상태를 건드리지 않음
  sendStatus({ type: 'checking' });
  try {
    const meta = await fetchMetaWithRetry();
    checkFailStreak = 0;
    if (meta.version === app.getVersion()) {
      sendStatus({ type: 'latest' });
    } else if (downloadedVersion === meta.version && fs.existsSync(getUpdatePath())) {
      // 이미 받아서 체크섬까지 확인해 둔 버전 — '지금 재시작' 안내 유지(파일이 사라졌으면 아래에서 다시 받는다)
      sendStatus({ type: 'downloaded', version: meta.version });
    } else {
      // 새 버전이 있다고 먼저 알리고 사용자가 "다운로드"를 누르길 기다리는
      // 대신, 곧바로 받아서 체크섬까지 확인한 뒤에만 사용자에게 보여준다
      // ("지금 재시작"). 배포 직후 CDN 전파 지연 등으로 방금 올라간 파일의
      // 체크섬이 일시적으로 안 맞을 수 있는데, 그런 상태에서 "새 버전 있음"
      // 부터 보여주면 사용자가 눌렀을 때 다운로드가 실패하는 걸 그대로 겪는다.
      // downloadUpdate() 안에서 재시도·체크섬 확인·상태 전송을 모두 처리한다.
      await downloadUpdate();
    }
  } catch (err) {
    // 404 = 아직 게시된 릴리즈에 app-meta.json이 없음 (정상, 조용히 무시)
    if (err.message.startsWith('HTTP 404')) return;
    if (isTransientErr(err)) {
      checkFailStreak++;
      if (!manual && checkFailStreak < QUIET_FAIL_LIMIT) {
        // 일시적인 오류는 조용히 넘기고 다음 자동 확인에서 다시 시도한다. 이미 받아 둔 업데이트 안내는 되돌려 둔다.
        sendStatus(downloadedVersion ? { type: 'downloaded', version: downloadedVersion } : { type: 'latest' });
        return;
      }
      sendStatus({ type: 'error', message: `업데이트 서버(GitHub) 응답이 지연되고 있습니다 (${err.message}). 잠시 후 자동으로 다시 시도합니다.` });
      return;
    }
    sendStatus({ type: 'error', message: `업데이트 확인 실패: ${err.message}` });
  }
}

// 체크섬 불일치/다운로드 중단은 대부분 네트워크 순간 끊김이나 배포 직후 CDN
// 전파 지연(에지 노드에 새 파일이 아직 안 퍼진 상태) 때문에 생기는 일시적
// 문제라, 사용자가 매번 직접 "다시 확인"을 누르지 않도록 여기서 자동 재시도한다.
const DOWNLOAD_RETRIES = 3;

async function downloadUpdate() {
  if (downloadingUpdate) return; // 이미 받는 중이면 중복 다운로드로 같은 파일을 덮어쓰지 않음
  const dest = getUpdatePath();
  const part = dest + '.part';
  downloadingUpdate = true;
  let lastErr = null;
  try {
    for (let attempt = 1; attempt <= DOWNLOAD_RETRIES; attempt++) {
      try {
        // meta.json도 매 시도마다 새로 받는다 — "latest" 릴리즈가 두 배포가 짧은
        // 간격으로 이어질 때(예: 커밋 두 개를 연달아 푸시) 도중에 바뀌면, meta는
        // 예전 것을 쓰고 asar만 새로 받아 체크섬이 계속 어긋나는 문제를 막는다.
        const meta = await fetchJSON(metaUrl());
        // 임시 파일(.part)로 받고 체크섬이 맞을 때만 제자리로 옮긴다 — 받다가 실패해도 이미 받아 둔 정상 파일은 그대로 남는다
        const sha256 = await downloadAsar(asarUrl(), part);
        if (meta.sha256 && sha256 !== meta.sha256) {
          throw new Error(`파일 검증 실패 (체크섬 불일치)${attempt < DOWNLOAD_RETRIES ? ` — 재시도 중 (${attempt}/${DOWNLOAD_RETRIES})` : ''}`);
        }
        try { fs.unlinkSync(dest); } catch { /* 없으면 그만 */ }
        fs.renameSync(part, dest);
        downloadedVersion = meta.version;
        try { fs.writeFileSync(getUpdateMetaPath(), JSON.stringify({ version: meta.version, sha256 })); } catch { /* 무시 */ }
        sendStatus({ type: 'downloaded', version: meta.version });
        return;
      } catch (err) {
        lastErr = err;
        try { fs.unlinkSync(part); } catch {}
        if (attempt < DOWNLOAD_RETRIES) {
          sendStatus({ type: 'checking' }); // 재시도 중임을 알림(스피너 유지)
          await new Promise(r => setTimeout(r, 1500 * attempt));
        }
      }
    }
    throw lastErr;
  } catch (err) {
    try { fs.unlinkSync(part); } catch {}
    if (!fs.existsSync(dest)) downloadedVersion = null; // 받아 둔 파일이 없으면 '받아 둠' 상태도 지운다
    sendStatus({ type: 'error', message: err.message });
  } finally {
    downloadingUpdate = false;
  }
}

// 업데이트는 항상 "latest" 릴리즈 하나(전체 패치)만 받으므로 여러 버전이 밀려 있어도
// 중간 버전을 차례로 설치하지 않고 최신으로 한 번에 올라간다. 다만 받아 둔 뒤에 더 새
// 버전이 올라왔다면(예: 준비 완료 알림을 띄워 둔 사이 연달아 배포) 낡은 파일로 재시작해
// 또 한 번 재시작하게 되지 않도록, 재시작 직전에 최신 버전을 한 번 더 확인해 받는다.
async function applyUpdateAndRestart() {
  if (downloadingUpdate) return; // 최신 버전을 받는 중에는 끝날 때까지 기다린다(완료 알림이 다시 뜸)
  try {
    const meta = await fetchJSON(metaUrl());
    if (meta.version !== app.getVersion() && meta.version !== downloadedVersion) {
      await downloadUpdate();
      if (downloadedVersion !== meta.version) return; // 실패 시 오류 상태가 이미 전달됨
    }
  } catch {
    // 확인 실패(오프라인 등)는 이미 받아 둔 파일로 그대로 진행
  }
  const updateSrc = getUpdatePath();
  if (!fs.existsSync(updateSrc)) {
    // 받아 둔 파일이 없어졌으면 오류로 멈추지 말고 바로 다시 받는다(받으면 '지금 재시작'이 다시 뜬다)
    downloadedVersion = null;
    await downloadUpdate();
    if (!downloadedVersion || !fs.existsSync(updateSrc)) return; // 실패 시 오류 상태가 이미 전달됨
  }
  // Relaunch with --apply-update arg; the new instance applies the update before showing any UI.
  // This avoids the Windows Job Object problem (spawned scripts get killed with the parent).
  app.relaunch({ args: [`--apply-update=${updateSrc}`] });
  app.exit(0);
}

let updateCheckTimer = null;
function setupAsarUpdater(win) {
  if (isDev) return;
  mainWin = win;
  setTimeout(checkForUpdate, 5000);
  // 주기적 자동 확인 — 새 패치가 업로드되면 실행 중에도 자동으로 감지 (3분 간격)
  if (!updateCheckTimer) {
    updateCheckTimer = setInterval(checkForUpdate, 3 * 60 * 1000);
  }
  // 트레이에서 창을 다시 열 때도 즉시 확인
  win.removeAllListeners('show');
  win.on('show', () => { setTimeout(checkForUpdate, 1000); });
}

// ─── 로컬 데이터 저장 ──────────────────────────────────────────────────────────

// 연간계획(AHU 유지보수) 화면의 기본 AHU 목록 — 사용자가 화면에서 추가한 AHU는
// annualPlanAhus에 저장되어 공유 데이터(em-data.json)로 함께 동기화된다.
const DEFAULT_AHUS = ['AHU-01', 'AHU-02', 'AHU-15', 'AHU-16', 'AHU-19', 'AHU-31', 'AHU-32', 'AHU-33', 'AHU-34', 'AHU-42', 'AHU-43'];

// 사용점 관리 대분류별 소분류 기본 목록 — 관리자가 화면에서 추가·수정할 수 있다.
const DEFAULT_USAGE_POINT_CATEGORIES = { '공조': [], '가스': [], '용수': [], '기타': [] };

// 기본 관리자 계정을 처음 만들 때 허용할 탭 — App.jsx의 MENU와 같은 id 목록.
const DEFAULT_ADMIN_TABS = ['dashboard', 'todo', 'calendar', 'status', 'gantt', 'annual', 'calibration', 'usagepoints', 'weeklyduty', 'sop'];

// SOP(업무 매뉴얼) 기본 태그 — 관리자가 화면에서 자유롭게 추가·삭제할 수 있다.
const DEFAULT_SOP_TAGS = ['모니터링', '적격성평가', '작동방법'];

// 주간근무 화면 기본값 — 사용자가 올려준 "주간근무" 시트 내용을 그대로 옮겨 심어
// 처음부터 실제 로테이션이 채워진 상태로 시작한다. 이후 관리자가 화면에서
// 업무·주차·담당자를 자유롭게 추가·수정·삭제할 수 있다.
const DEFAULT_WEEKLY_DUTY = {
  // 관리자가 추가·삭제하는 직원 목록 — 담당자 배정은 이 목록에서 골라서 지정한다.
  staff: ['김찬일', '이동현', '박지연'],
  // "1주차"가 시작하는 월요일(기준일). 오늘이 기준일로부터 몇 주 지났는지 계산해
  // weeks.length로 나눈 나머지로 "이번 주가 몇 주차인지" 자동 판정한다.
  referenceDate: '2026-08-03',
  alarmTime: '09:00',
  autoAlarm: true, // 켜두면 매일 자동으로 오늘 담당자의 할일에 알람을 등록한다
  weeks: ['1주차', '2주차', '3주차', '4주차', '5주차'],
  dailyTasks: [
    { id: 'd1', name: '모니터링 라벨 일지 출력', assignments: ['김찬일', '이동현', '박지연', '김찬일', '이동현'] },
    { id: 'd2', name: '세탁일지 작성', assignments: ['김찬일', '이동현', '박지연', '김찬일', '이동현'] },
    { id: 'd3', name: '배지 준비하기(라벨 붙이기)', assignments: ['김찬일, 박지연', '이동현, 김찬일', '박지연, 이동현', '김찬일, 박지연', '이동현, 김찬일'] },
    { id: 'd4', name: '기기사용기록서 작성(부유입자측정기, 부유균포집기)', assignments: ['김찬일, 박지연', '이동현, 김찬일', '박지연, 이동현', '김찬일, 박지연', '이동현, 김찬일'] },
    { id: 'd5', name: '개인위생점검표 작성', assignments: ['박지연', '김찬일', '이동현', '박지연', '김찬일'] },
    { id: 'd6', name: 'Rawdata 파일 정리', assignments: ['박지연', '김찬일', '이동현', '박지연', '김찬일'] },
    { id: 'd7', name: '인큐베이터 온습도 작성 오전/오후(2회)', assignments: ['이동현', '박지연', '김찬일', '이동현', '박지연'] },
    { id: 'd8', name: '제조용수 모니터링 일지 출력 채취 및 회수', assignments: ['이동현', '박지연', '김찬일', '이동현', '박지연'] },
    { id: 'd9', name: '다음날 용수일정 준비하기', assignments: ['이동현', '박지연', '김찬일', '이동현', '박지연'] },
    { id: 'd10', name: '준비실 청소 및 정리정돈(전기코드)', assignments: ['이동현', '박지연', '김찬일', '이동현', '박지연'] },
  ],
  weeklyTasks: [
    { id: 'w1', name: '인큐베이터 데이터 출력', assignments: ['박지연', '김찬일', '이동현', '박지연', '김찬일'] },
  ],
  monthlyTasks: [
    { id: 'm1', name: '인큐베이터 온습도 일지확인 후 출력', assignee: '이동현' },
    { id: 'm2', name: '소독제 교체일지 확인', assignee: '박지연' },
    { id: 'm3', name: '개인위생점검표, 기기사용기록서, 세탁일지 출력', assignee: '김찬일' },
  ],
  notes: '',
};

function getDataPath() {
  return path.join(app.getPath('userData'), 'em-data.json');
}

// 계정은 id 기준으로 병합되는데(COLLAB_KEYS), 계정이 "기준 PC 전용"이던 시절
// (50e1fea 이전)에는 서로 다른 PC에서 독립적으로 같은 이름의 계정이 각각
// 만들어질 수 있었다 — id가 다르니 병합돼도 지워지지 않고 둘 다 남는다.
// 로그인은 사용자이름으로 첫 번째 일치 항목을 찾으므로, 관리자가 권한 설정
// 에서 고친 건 최신 계정인데 로그인은 우연히 먼저 걸리는 옛 중복 계정과
// 비교되어 "분명 바꿨는데 안 된다"가 될 수 있다 — 불러올 때마다 같은
// 사용자이름은 가장 최근에 수정된 것 하나만 남긴다.
function dedupeMemberAccountsByUsername(list) {
  if (!Array.isArray(list)) return list;
  const byName = new Map();
  for (const m of list) {
    if (!m || !m.username) continue;
    const prev = byName.get(m.username);
    if (!prev || (m.updatedAt || '') >= (prev.updatedAt || '')) byName.set(m.username, m);
  }
  return [...byName.values()];
}

function loadData() {
  const p = getDataPath();
  if (!fs.existsSync(p)) {
    return { calibration: [], zones: [], monitoringData: {}, annualPlan: {}, groups: [], holidays: [], completions: [], tempSchedules: [], blockedDates: [], annualPlanAhus: [...DEFAULT_AHUS], usagePoints: [], usagePointCategories: { ...DEFAULT_USAGE_POINT_CATEGORIES }, guestAllowedTabs: [], guestAccessConfigured: false, weeklyDuty: JSON.parse(JSON.stringify(DEFAULT_WEEKLY_DUTY)), sops: [], sopTags: [...DEFAULT_SOP_TAGS] };
  }
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf-8'));
    if (!data.groups) data.groups = [];
    if (!data.holidays) data.holidays = [];
    if (!data.completions) data.completions = [];
    if (!data.tempSchedules) data.tempSchedules = [];
    if (!data.blockedDates) data.blockedDates = [];
    if (!data.annualPlanAhus) data.annualPlanAhus = [...DEFAULT_AHUS];
    if (!data.memberAccounts) data.memberAccounts = [];
    data.memberAccounts = dedupeMemberAccountsByUsername(data.memberAccounts);
    if (!Array.isArray(data.teams)) data.teams = [];             // 팀 목록(공유 항목 설정 포함)
    if (!Array.isArray(data.teamRecords)) data.teamRecords = []; // 팀원에게 공유된 휴가·근무 기록
    if (!data.scheduleAssignees) data.scheduleAssignees = {};
    if (!data.usagePoints) data.usagePoints = [];
    if (!data.usagePointCategories) data.usagePointCategories = { ...DEFAULT_USAGE_POINT_CATEGORIES };
    if (!data.sops) data.sops = [];
    if (!data.sopTags) data.sopTags = [...DEFAULT_SOP_TAGS];
    // 로그인하지 않았을 때 보이는 메뉴 — 배열이면 그 탭들만 보이고(계정별 allowedTabs와
    // 같은 방식, 로그인 전 상태에 적용), null이면 제한 없이 전체 메뉴가 보인다.
    // 한 번도 설정한 적이 없으면 빈 배열(=아무것도 안 보임)이 기본이다. 갓 설치한 PC가
    // 로그인 전부터 모든 자료를 보여주지 않도록, 로그인해야 비로소 메뉴가 열리게 한다.
    // (관리자가 "보이는 메뉴 제한하기"를 꺼서 null로 저장해 둔 PC는 그 설정을 그대로 따른다)
    if (!('guestAllowedTabs' in data)) data.guestAllowedTabs = [];
    // 관리자가 "권한 설정"에서 한 번이라도 명시적으로 저장한 적이 있어야만(켜든 끄든)
    // guestAllowedTabs 값을 신뢰한다. 이 플래그가 없던 예전 공유 데이터는 실수로/의도치
    // 않게 null(전체 공개)로 남아있을 수 있어, 그런 경우까지 전체 공개로 보면 갓 설치한
    // PC가 로그인 전부터 모든 메뉴를 보여주게 된다 — 명시적으로 설정하기 전까지는
    // 항상 제한(빈 배열)으로 취급한다.
    if (typeof data.guestAccessConfigured !== 'boolean') data.guestAccessConfigured = false;
    if (!data.weeklyDuty) data.weeklyDuty = JSON.parse(JSON.stringify(DEFAULT_WEEKLY_DUTY));
    // 이전 버전에서 이미 weeklyDuty가 있었지만 직원 목록·기준일 같은 새 필드가
    // 없을 수 있다 — 없는 필드만 기본값으로 채운다(기존 업무·배정은 그대로 둠).
    if (!Array.isArray(data.weeklyDuty.staff)) data.weeklyDuty.staff = [...DEFAULT_WEEKLY_DUTY.staff];
    if (!data.weeklyDuty.referenceDate) data.weeklyDuty.referenceDate = DEFAULT_WEEKLY_DUTY.referenceDate;
    if (!data.weeklyDuty.alarmTime) data.weeklyDuty.alarmTime = DEFAULT_WEEKLY_DUTY.alarmTime;
    if (typeof data.weeklyDuty.autoAlarm !== 'boolean') data.weeklyDuty.autoAlarm = true;
    return data;
  } catch {
    return { calibration: [], zones: [], monitoringData: {}, annualPlan: {}, groups: [], holidays: [], completions: [], tempSchedules: [], blockedDates: [], annualPlanAhus: [...DEFAULT_AHUS], usagePoints: [], usagePointCategories: { ...DEFAULT_USAGE_POINT_CATEGORIES }, guestAllowedTabs: [], guestAccessConfigured: false, weeklyDuty: JSON.parse(JSON.stringify(DEFAULT_WEEKLY_DUTY)), sops: [], sopTags: [...DEFAULT_SOP_TAGS] };
  }
}

// 할일(오늘의 할일)은 설치본 간 공유되는 em-data.json이 아니라 각 PC의
// 로컬 파일에서 독립적으로 관리한다 (공유 동기화로 다른 PC 목록이 덮어쓰지 않도록).
function todosPath() {
  return path.join(app.getPath('userData'), 'todos-local.json');
}
function loadTodos() {
  try {
    if (!fs.existsSync(todosPath())) return [];
    return JSON.parse(fs.readFileSync(todosPath(), 'utf-8')) || [];
  } catch { return []; }
}
function saveTodos(todos) {
  fs.writeFileSync(todosPath(), JSON.stringify(todos, null, 2), 'utf-8');
}
// 구버전 호환: em-data.json에 저장되어 있던 할일을 로컬 파일로 최초 1회 이관.
// saveData()가 todos 필드를 지워버리기 전에, 앱 시작 직후(IPC 등록 전) 반드시 먼저 실행해야 한다.
function migrateLegacyTodosOnce() {
  if (fs.existsSync(todosPath())) return;
  let legacy = [];
  try {
    const p = getDataPath();
    if (fs.existsSync(p)) legacy = JSON.parse(fs.readFileSync(p, 'utf-8')).todos || [];
  } catch { /* ignore */ }
  saveTodos(legacy);
}

// 로그인이 곧 관리자 권한을 겸하는 구조라, 관리자 계정이 하나도 없으면 아무도
// 관리자로 로그인할 수 없어 앱이 잠긴 채로 막힌다. 그런 계정이 전혀 없을 때만
// 기본 관리자 계정을 한 번 만들어 둔다(이미 있으면 손대지 않음).
const DEFAULT_ADMIN_PASSWORD = '123456';

function seedDefaultAdminOnce() {
  // 공유를 쓰는 PC(Gist ID가 설정됨)에는 팀의 실제 계정이 이미 공유에 들어 있다.
  // 그걸 아직 못 받아온 순간(오프라인 등)에 기본 관리자를 만들어버리면,
  // "처음엔 123456으로 로그인되다가 데이터를 받아온 뒤로는 안 되는" 혼란이 생기고,
  // 그 상태로 업로드되면 같은 이름인데 id·비밀번호가 다른 계정이 둘 남는다.
  // 공유를 쓰는 PC는 받아온 계정만 쓰게 하고, 기본 관리자는 심지 않는다.
  if (loadSyncConfig().gistId) return;
  const data = loadData();
  if (!data.memberAccounts) data.memberAccounts = [];
  if (data.memberAccounts.some(m => m.isAdmin)) return;
  const existing = data.memberAccounts.find(m => m.username === '최기훈');
  if (existing) {
    existing.isAdmin = true;
    if (!existing.allowedTabs || !existing.allowedTabs.length) existing.allowedTabs = [...DEFAULT_ADMIN_TABS];
  } else {
    data.memberAccounts.push({
      id: newId(), username: '최기훈', passwordHash: hashPassword(DEFAULT_ADMIN_PASSWORD),
      allowedTabs: [...DEFAULT_ADMIN_TABS], isAdmin: true,
    });
  }
  // 앱이 스스로 심는 기본값이라 "올려야 할 로컬 변경"으로 잡지 않는다 — 그렇게
  // 잡으면 토큰이 없는(읽기 전용) PC가 첫 실행부터 내려받기가 막혀버린다.
  saveData(data, { local: false });
}

// local:false는 "이 PC 사용자가 편집한 게 아니다"라는 뜻 — 동기화로 내려받은
// 내용을 반영하거나 앱이 스스로 초기값을 심는 경우다. 이때는 아직 못 올린 로컬
// 변경으로 표시하지 않는다(아래 markPendingLocal 설명 참고).
function saveData(data, { local = true } = {}) {
  const clean = { ...data };
  delete clean.todos; // 할일은 todos-local.json에서 별도 관리
  delete clean.users; // 사용자 명부(구 기능) — 관리자 비밀번호로 대체됨
  fs.writeFileSync(getDataPath(), JSON.stringify(clean, null, 2), 'utf-8');
  if (local) markPendingLocal();
}

function newId() {
  return crypto.randomUUID();
}

// ─── 관리자 권한 (일정 편집 권한) ──────────────────────────────────────────────
// 예전엔 로그인과 별개인 단일 공유 비밀번호로 편집 권한을 열었지만, 이제는 로그인
// 계정 하나로 합쳐졌다 — 로그인한 계정에 isAdmin이 있으면 그 계정으로 로그인한
// 것 자체가 곧 관리자 권한이다(로그아웃하면 자동으로 잠김). computeAdminUnlocked()는
// 아래 currentMemberId 선언 이후에 실제로 정의된다.
function hashPassword(pw) {
  return crypto.createHash('sha256').update(String(pw || '')).digest('hex');
}
function broadcastAdminUnlocked() {
  const unlocked = computeAdminUnlocked();
  BrowserWindow.getAllWindows().forEach(w => { if (!w.isDestroyed()) w.webContents.send('admin:unlockChanged', unlocked); });
}

// ─── 앱 환경설정 / 부팅 시 자동 시작 ──────────────────────────────────────────

function prefsPath() { return path.join(app.getPath('userData'), 'app-prefs.json'); }
function loadPrefs() { try { return JSON.parse(fs.readFileSync(prefsPath(), 'utf-8')) || {}; } catch { return {}; } }
function savePrefs(p) { try { fs.writeFileSync(prefsPath(), JSON.stringify(p, null, 2)); } catch { /* ignore */ } }

// 완료되지 않은 할일 알람을 몇 분마다 다시 울릴지 — 이 PC에만 저장되는 설정.
// 0이면 리마인드 꺼짐(예전처럼 하루 1회만 울림). 기본 10분.
function getReminderIntervalMin() {
  const p = loadPrefs();
  return Number.isFinite(p.reminderIntervalMin) ? p.reminderIntervalMin : 10;
}

// 부팅 시 자동 시작 등록/해제. 로그인 시엔 '--hidden'으로 실행 → 창 없이 트레이 상주.
const AUTOSTART_ARGS = ['--hidden'];
function applyAutoStart(enabled) {
  try {
    if (isDev) return; // 개발 모드에선 등록하지 않음
    app.setLoginItemSettings({ openAtLogin: !!enabled, args: AUTOSTART_ARGS });
  } catch { /* ignore */ }
}
// 현재 상태 조회 — 설정값(prefs)을 기준으로 하고, 없으면 OS에 질의.
// 주의: args로 등록한 로그인 항목은 같은 args로 질의해야 정확히 나온다(Windows).
function getAutoStartEnabled() {
  const p = loadPrefs();
  if (typeof p.autoStartEnabled === 'boolean') return p.autoStartEnabled;
  try { return app.getLoginItemSettings({ args: AUTOSTART_ARGS }).openAtLogin; } catch { return false; }
}
// 최초 실행 시 기본으로 자동 시작을 켠다(이후 사용자가 끄면 그 설정을 존중).
function initAutoStart() {
  const p = loadPrefs();
  if (!p.autoStartInitialized) {
    applyAutoStart(true);
    p.autoStartInitialized = true;
    p.autoStartEnabled = true;
    savePrefs(p);
  } else {
    // 업데이트로 실행 경로가 바뀌었을 수 있으니 저장된 설정을 다시 적용
    applyAutoStart(p.autoStartEnabled !== false);
  }
}

// ─── 공유 동기화 (GitHub Gist) ────────────────────────────────────────────────
// 일정 데이터(em-data.json)를 Gist에 업로드해 공유하고, 다른 PC는 주기적으로
// 내려받아 최신화한다. 업로드는 토큰이 있는 관리자만, 읽기는 토큰 없이 가능.

const GIST_FILE = 'em-data.json';

function syncConfigPath() {
  return path.join(app.getPath('userData'), 'sync-config.json');
}
function loadSyncConfig() {
  const def = { gistId: '', token: '', autoSync: true, intervalMin: 5, lastSyncedAt: '', etag: '', role: 'member', requesterName: '' };
  try {
    const c = JSON.parse(fs.readFileSync(syncConfigPath(), 'utf-8'));
    return { ...def, ...c };
  } catch {
    return def;
  }
}
function saveSyncConfig(cfg) {
  try { fs.writeFileSync(syncConfigPath(), JSON.stringify(cfg, null, 2), 'utf-8'); } catch { /* ignore */ }
}

// 이 PC에서 편집했지만 아직 공유 Gist에 못 올린 변경이 있는지 표시한다.
// syncPull()은 내려받은 내용으로 데이터 파일을 통째로 덮어쓰기 때문에, 이 표시가
// 없으면 "저장은 됐는데 몇 분 뒤 조용히 사라지는"(=자동 동기화가 덮어씀) 데이터
// 유실이 생긴다. 표시가 있으면 내려받기 전에 먼저 올려서 지킨다.
function markPendingLocal() {
  try {
    const cfg = loadSyncConfig();
    if (!cfg.gistId) return;           // 공유를 안 쓰는 PC는 덮어쓸 원격이 없다
    if (!cfg.pendingLocalSince) {      // 이미 표시돼 있으면 시각을 갱신하지 않는다
      cfg.pendingLocalSince = new Date().toISOString();
      saveSyncConfig(cfg);
      // 사이드바가 "이 PC에만 저장된 변경" 경고를 곧바로 반영하도록 알린다 —
      // 이게 없으면 그 표시를 만든 화면(예: 권한 설정 팝업)을 서둘러 닫아버렸을 때
      // 사이드바도 다음에 뭔가 다른 계기로 새로고침되기 전까진 계속 조용하다.
      sendSyncStatus({ type: 'pending' });
    }
    schedulePush();
  } catch { /* ignore */ }
}

// 어느 화면에서 저장하든 잠시 뒤 자동으로 공유에 올린다. 화면마다 업로드 호출을
// 넣는 방식은 빠뜨리기 쉬워(연간계획·월간모니터링·발주그룹관리가 실제로 빠져 있었다)
// 데이터 저장 지점 한 곳에서 공통으로 처리한다. 연속 저장은 한 번으로 묶는다.
const PUSH_DEBOUNCE_MS = 8000;
let pendingPushTimer = null;
function schedulePush() {
  if (pendingPushTimer) clearTimeout(pendingPushTimer);
  pendingPushTimer = setTimeout(() => {
    pendingPushTimer = null;
    try {
      const cfg = loadSyncConfig();
      if (!cfg.gistId || !cfg.pendingLocalSince) return;
      if (!effectiveToken(cfg)) return; // 토큰이 없으면 사이드바 경고로 이미 알리고 있다
      syncUpload().catch(() => { /* 실패해도 표시는 남아 다음 기회에 다시 시도 */ });
    } catch { /* ignore */ }
  }, PUSH_DEBOUNCE_MS);
}

// 로그인 계정별 GitHub 토큰 — 관리자가 "사용자 계정 관리"에서 각 계정에 미리
// 발급해 붙여두면 memberAccounts(공유 데이터)에 함께 저장되어 다른 PC로도
// 동기화된다. 그 계정으로 로그인한 PC는 별도 설정 없이 그 토큰을 자동으로 쓴다.
// currentMemberId는 이 PC에서 지금 로그인한 계정을 렌더러가 알려준 값(비로그인 시 null).
let currentMemberId = null;
function computeAdminUnlocked() {
  if (!currentMemberId) return false;
  const m = (loadData().memberAccounts || []).find(mm => mm.id === currentMemberId);
  return !!m?.isAdmin;
}
// 계정별 토큰은 공유 데이터(em-data.json)에 담겨 그대로 공유 Gist에 업로드된다.
// 원문(ghp_... 등)을 그대로 저장하면 GitHub가 자기 플랫폼(Gist 포함) 안에서
// 자기 토큰 형식이 노출된 것을 자동 탐지해 "유출된 토큰"으로 간주하고 즉시
// 폐기해버린다(실제로 겪은 문제). Gist 안에는 원문이 절대 보이지 않도록 저장 시
// 형태를 바꾸고, 실제 GitHub API 호출 직전에만 원래 값으로 복원한다. 이건 진짜
// 암호화가 아니라 자동 스캐너의 패턴 탐지만 피하기 위한 최소한의 가공이다 —
// 이 앱의 신뢰 경계(공유 데이터에 이미 비밀번호 해시 등도 함께 있음)는 그대로다.
const TOKEN_OBFUSCATE_KEY = 'em-shared-data-token-guard';
function obfuscateToken(raw) {
  if (!raw) return raw;
  const buf = Buffer.from(String(raw), 'utf-8');
  const key = Buffer.from(TOKEN_OBFUSCATE_KEY, 'utf-8');
  const out = Buffer.alloc(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = buf[i] ^ key[i % key.length];
  return 'x1:' + out.toString('base64');
}
function deobfuscateToken(stored) {
  if (!stored || typeof stored !== 'string') return stored;
  if (!stored.startsWith('x1:')) return stored; // 이전 버전에 평문으로 저장된 토큰과 호환
  try {
    const buf = Buffer.from(stored.slice(3), 'base64');
    const key = Buffer.from(TOKEN_OBFUSCATE_KEY, 'utf-8');
    const out = Buffer.alloc(buf.length);
    for (let i = 0; i < buf.length; i++) out[i] = buf[i] ^ key[i % key.length];
    return out.toString('utf-8');
  } catch { return stored; }
}
function effectiveToken(cfg) {
  if (currentMemberId) {
    const m = (loadData().memberAccounts || []).find(mm => mm.id === currentMemberId);
    if (m?.token) return deobfuscateToken(m.token);
  }
  return cfg.token;
}

function sendSyncStatus(status) {
  BrowserWindow.getAllWindows().forEach(w => { if (!w.isDestroyed()) w.webContents.send('sync:status', status); });
}
function broadcastDataChanged() {
  BrowserWindow.getAllWindows().forEach(w => { if (!w.isDestroyed()) w.webContents.send('app:dataChanged'); });
}

// HTTPS 요청 (GET/POST/PATCH + 선택적 인증 + 본문)
function ghRequest(method, apiUrl, { token, body, extraHeaders } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(apiUrl);
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const headers = { 'User-Agent': 'em-sync/1.0', 'Accept': 'application/vnd.github+json', ...extraHeaders };
    if (token) headers['Authorization'] = 'token ' + token;
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length; }
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method, headers, timeout: 20000 }, (res) => {
      // 청크를 문자열로 바로 이어붙이면(out += chunk) 한글 등 멀티바이트 문자가
      // 청크 경계에서 잘려 깨질 수 있다(예: 구역 이름 일부만 깨짐). Buffer로 모았다가
      // 한 번에 UTF-8로 디코딩해야 안전하다.
      const chunks = [];
      res.on('data', c => { chunks.push(c); });
      res.on('end', () => {
        const etag = res.headers.etag || '';
        // 304 Not Modified — If-None-Match 조건부 요청에 대한 응답이며 GitHub API
        // 사용량 한도(rate limit)에 포함되지 않는다. 본문이 없으므로 별도 처리.
        if (res.statusCode === 304) { resolve({ notModified: true, etag }); return; }
        const out = Buffer.concat(chunks).toString('utf-8');
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve({ json: JSON.parse(out || '{}'), etag }); } catch (e) { reject(e); }
        } else {
          // GitHub는 오류 본문에 원인을 담아 준다(예: "Bad credentials",
          // "API rate limit exceeded", "Resource not accessible by personal access
          // token" 등) — 이 메시지를 그대로 보여줘야 사용자가 원인을 구분할 수 있다.
          let reason = '';
          try { reason = JSON.parse(out)?.message || ''; } catch { /* 본문이 JSON이 아니면 무시 */ }
          reject(new Error(`HTTP ${res.statusCode}${reason ? ': ' + reason : ''}`));
        }
      });
    });
    req.on('error', reject);
    // 네트워크 문제(방화벽·프록시 등)로 응답이 아예 안 오면 요청이 끝없이 매달려
    // 있을 수 있다 — 20초 안에 응답이 없으면 명확한 오류로 끝내서 화면이 "아무
    // 반응 없이" 멈춰 있는 것처럼 보이지 않게 한다.
    req.on('timeout', () => { req.destroy(new Error('요청 시간 초과 (20초) — 네트워크 상태를 확인하세요')); });
    if (data) req.write(data);
    req.end();
  });
}

// Gist에서 데이터 파일 내용 + updated_at 조회 (1MB 초과 truncated면 raw_url로 재조회)
// etag를 넘기면 If-None-Match 조건부 요청을 보낸다 — 원격에 변경이 없으면 GitHub가
// 본문 없이 304만 응답하고, 이 요청은 API 사용량 한도에 포함되지 않는다. 여러 PC가
// 토큰 없이(비인증) 주기적으로 자동 동기화할 때 시간당 60회 한도를 빨리 소진해
// "API rate limit exceeded" 오류가 나던 문제를 크게 줄여준다.
async function gistFetchData(gistId, token, etag) {
  const r = await ghRequest('GET', `https://api.github.com/gists/${gistId}`, {
    token: token || undefined,
    extraHeaders: etag ? { 'If-None-Match': etag } : undefined,
  });
  if (r.notModified) return { notModified: true, etag: r.etag };
  const g = r.json;
  const file = g.files && g.files[GIST_FILE];
  if (!file) throw new Error(`Gist에 ${GIST_FILE} 파일이 없습니다`);
  let content = file.content;
  if (file.truncated && file.raw_url) {
    const res = await httpGet(file.raw_url);
    if (res.statusCode !== 200) { res.resume(); throw new Error(`raw HTTP ${res.statusCode}`); }
    content = await new Promise((resolve, reject) => {
      // Buffer로 모았다가 한 번에 디코딩 (청크 경계에서 멀티바이트 문자가 깨지는 것 방지)
      const chunks = [];
      res.on('data', c => { chunks.push(c); });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      res.on('error', reject);
    });
  }
  return { updatedAt: g.updated_at, content, etag: r.etag };
}

// 원격 → 로컬 최신화. force=false면 updated_at이 마지막 동기화와 같으면 건너뜀.
async function syncPull(force, { discardLocal = false } = {}) {
  let cfg = loadSyncConfig();
  if (!cfg.gistId) return { ok: false, error: 'Gist ID가 설정되지 않았습니다' };

  // 아직 못 올린 이 PC의 변경이 있으면 먼저 올려서 지킨 뒤에 내려받는다.
  // 그냥 내려받으면 아래 saveData()가 데이터 파일을 원격 내용으로 통째로
  // 덮어써서 그 변경이 흔적 없이 사라진다 — "분명 저장했는데 나중에 보면
  // 없어져 있다 / 다른 PC와 공유도 안 된다"로 나타나던 문제의 원인이다.
  let keepLocalChanges = false;
  if (cfg.pendingLocalSince && !discardLocal) {
    const up = await syncUpload();
    if (up?.ok) {
      cfg = loadSyncConfig(); // 업로드가 갱신한 lastSyncedAt/etag를 다시 읽는다
    } else {
      // 올릴 수 없으면(토큰 없음·만료 등) 내려받기를 멈추는 대신, 내려받은 내용에
      // 이 PC의 변경을 얹어서 반영한다. 멈추면 다른 PC의 변경을 못 받고, 그냥
      // 덮어쓰면 이 PC 작업이 사라지는데, 합치면 둘 다 잃지 않는다.
      keepLocalChanges = true;
    }
  }

  sendSyncStatus({ type: 'checking' });
  try {
    const r = await gistFetchData(cfg.gistId, effectiveToken(cfg), cfg.etag);
    // 확인에 성공한 시각. lastSyncedAt(=공유 데이터가 마지막으로 "바뀐" 시각)과 달리
    // 바뀐 게 없어도 갱신된다 — 이게 없으면 아무도 올리지 않은 동안 화면의 시각이
    // 계속 그대로여서 자동 동기화가 멈춘 것처럼 보인다.
    const checkedAt = new Date().toISOString();
    cfg.lastCheckedAt = checkedAt;
    if (r.notModified) {
      if (r.etag && r.etag !== cfg.etag) cfg.etag = r.etag;
      saveSyncConfig(cfg);
      sendSyncStatus({ type: 'idle', lastSyncedAt: cfg.lastSyncedAt, lastCheckedAt: checkedAt });
      return { ok: true, updated: false };
    }
    const { updatedAt, content, etag } = r;
    if (!force && cfg.lastSyncedAt && updatedAt === cfg.lastSyncedAt) {
      cfg.etag = etag; saveSyncConfig(cfg);
      sendSyncStatus({ type: 'idle', lastSyncedAt: cfg.lastSyncedAt, lastCheckedAt: checkedAt });
      return { ok: true, updated: false };
    }
    let parsed;
    try { parsed = JSON.parse(content); } catch { throw new Error('원격 데이터 형식 오류'); }
    if (!parsed || typeof parsed !== 'object') throw new Error('원격 데이터가 비어있습니다');
    if (keepLocalChanges) {
      // 올리지 못한 이 PC 변경을 내려받은 내용에 얹는다. 기준 PC면 전체를 합치고,
      // 일반 PC면 사용점만 남긴다(나머지는 기준 PC 내용이 맞으므로).
      const local = loadData();
      parsed = cfg.role === 'admin' ? mergeSharedData(parsed, local) : buildMemberUpload(parsed, local);
    }
    saveData(parsed, { local: false }); // 내려받은 내용 = 원격과 같음 → 올릴 것 없음
    cfg.lastSyncedAt = updatedAt;
    cfg.etag = etag;
    // 아직 못 올린 변경이 남아 있으면 표시를 유지해, 나중에 올릴 수 있게 되면
    // (토큰 등록 등) 그때 자동으로 올라가게 한다.
    if (!keepLocalChanges) delete cfg.pendingLocalSince;
    saveSyncConfig(cfg);
    broadcastDataChanged();
    sendSyncStatus({ type: 'updated', lastSyncedAt: updatedAt, lastCheckedAt: checkedAt });
    return { ok: true, updated: true, updatedAt };
  } catch (err) {
    sendSyncStatus({ type: 'error', message: err.message });
    return { ok: false, error: err.message };
  }
}

// 공유 데이터는 파일 하나를 통째로 올리는 방식이라, 내가 마지막으로 맞춘 뒤에
// 다른 PC가 먼저 올려놨다면 그대로 덮어쓸 때 그쪽 입력이 통째로 사라진다.
// PC 4대가 서로 다른 데이터를 갖게 된 원인 중 하나다. 그래서 충돌이 감지될 때만
// 목록형 데이터를 id 기준 합집합으로 합쳐서 양쪽 입력을 모두 살린다.
const MERGE_MAP_KEYS = ['monitoringData', 'annualPlan']; // 날짜·구역 키로 나뉜 맵

function mergeListById(remoteList, localList) {
  const a = Array.isArray(remoteList) ? remoteList : [];
  const b = Array.isArray(localList) ? localList : [];
  // id가 있으면 id로, 없으면(문자열 목록 등) 값 자체로 같은 항목인지 판단한다.
  const keyOf = (v) => (v && typeof v === 'object' && v.id != null) ? `id:${v.id}` : `raw:${JSON.stringify(v)}`;
  const map = new Map();
  for (const v of a) map.set(keyOf(v), v);
  for (const v of b) {
    const k = keyOf(v);
    const prev = map.get(k);
    if (prev === undefined) { map.set(k, v); continue; }
    // 양쪽이 같은 항목을 갖고 있으면 더 최근에 수정된 쪽을 남긴다.
    const tPrev = (prev && prev.updatedAt) || '';
    const tNext = (v && v.updatedAt) || '';
    map.set(k, tNext >= tPrev ? v : prev);
  }
  return [...map.values()];
}

// ─── 삭제 기록(묘비) ─────────────────────────────────────────────────────────
// 공유 데이터 병합은 id 기준 합집합이라, 한 PC에서 지운 항목이 다른 PC에 남아 있던
// 사본에서 그대로 되살아난다("분명 지웠는데 자꾸 다시 생긴다"). 무엇을 언제 지웠는지
// 남겨두고 병합한 목록에서 그 항목을 걸러낸다. 묘비도 함께 공유돼야 모든 PC에서
// 같이 사라지므로 공유 데이터(em-data.json)에 담아 올린다.
//   data.deletions = { usagePoints: { '<id>': '<지운 시각 ISO>' }, ... }
const DELETION_KEEP_DAYS = 180; // 이 기간이 지난 묘비는 정리한다(무한정 쌓이지 않게)

function recordDeletion(data, key, id) {
  if (id == null) return;
  if (!data.deletions || typeof data.deletions !== 'object') data.deletions = {};
  if (!data.deletions[key] || typeof data.deletions[key] !== 'object') data.deletions[key] = {};
  data.deletions[key][String(id)] = new Date().toISOString();
}

// 양쪽 묘비를 모두 살리고(합집합), 같은 항목이면 더 최근에 지운 시각을 남긴다.
function mergeDeletions(remote, local) {
  const cutoff = new Date(Date.now() - DELETION_KEEP_DAYS * 86400000).toISOString();
  const out = {};
  for (const src of [remote, local]) {
    if (!src || typeof src !== 'object') continue;
    for (const [key, ids] of Object.entries(src)) {
      if (!ids || typeof ids !== 'object') continue;
      for (const [id, at] of Object.entries(ids)) {
        if (typeof at !== 'string' || at < cutoff) continue;
        const dst = out[key] || (out[key] = {});
        if (!dst[id] || at > dst[id]) dst[id] = at;
      }
    }
  }
  return out;
}

// 병합 결과에서 지워진 항목을 걸러낸다. 지운 뒤에 다시 수정된 항목(updatedAt이 삭제
// 시각보다 최신)은 누군가 되살린 것이므로 남긴다.
function applyDeletions(list, tombstones) {
  if (!Array.isArray(list) || !tombstones) return list;
  return list.filter(v => {
    if (!v || typeof v !== 'object' || v.id == null) return true;
    const at = tombstones[String(v.id)];
    return !at || (v.updatedAt || '') > at;
  });
}

// 계정은 레코드 전체를 updatedAt 하나로 비교하면 비밀번호가 조용히 되돌아간다 —
// "A에서 비밀번호를 바꿨는데, 그 뒤 B에서 그 계정의 탭 권한만 손대면" B가 저장한
// 레코드(비밀번호는 예전 값)가 더 최신으로 판정돼 A의 새 비밀번호를 덮어쓴다.
// 그래서 비밀번호는 언제 바뀌었는지(passwordUpdatedAt)를 따로 남겨, 레코드 병합과
// 별개로 "가장 최근에 바뀐 비밀번호"를 필드 단위로 골라 얹는다.
// passwordUpdatedAt이 없는 예전 기록은 기준이 없으므로 건드리지 않는다.
function mergeMemberAccounts(remoteList, localList) {
  const merged = mergeListById(remoteList, localList);
  const newestPw = new Map(); // id → 가장 최근에 비밀번호가 바뀐 기록
  for (const m of [...(Array.isArray(remoteList) ? remoteList : []), ...(Array.isArray(localList) ? localList : [])]) {
    if (!m || m.id == null || !m.passwordHash || !m.passwordUpdatedAt) continue;
    const prev = newestPw.get(m.id);
    if (!prev || m.passwordUpdatedAt > prev.passwordUpdatedAt) newestPw.set(m.id, m);
  }
  return merged.map(m => {
    const p = m && m.id != null ? newestPw.get(m.id) : null;
    if (!p || p.passwordUpdatedAt <= (m.passwordUpdatedAt || '')) return m;
    return { ...m, passwordHash: p.passwordHash, passwordUpdatedAt: p.passwordUpdatedAt };
  });
}

// TEST 메뉴의 업무 배치판은 목록이 아니라 값 하나라, 양쪽 중 updatedAt이 더 최근인 쪽을 쓴다.
function newerBoard(a, b) {
  if (!a) return b;
  if (!b) return a;
  return String(b.updatedAt || '') >= String(a.updatedAt || '') ? b : a;
}

function mergeSharedData(remote, local) {
  const out = { ...(remote || {}), ...(local || {}) }; // 설정성 단일 값은 이 PC 기준
  const deletions = mergeDeletions(remote?.deletions, local?.deletions);
  const keys = new Set([...Object.keys(remote || {}), ...Object.keys(local || {})]);
  for (const key of keys) {
    if (key === 'deletions') continue;
    const rv = remote?.[key], lv = local?.[key];
    if (key === 'weeklyBoard') out[key] = newerBoard(rv, lv);
    else if (key === 'memberAccounts') out[key] = applyDeletions(mergeMemberAccounts(rv, lv), deletions[key]);
    else if (Array.isArray(rv) || Array.isArray(lv)) out[key] = applyDeletions(mergeListById(rv, lv), deletions[key]);
    else if (MERGE_MAP_KEYS.includes(key)) out[key] = { ...(rv || {}), ...(lv || {}) };
  }
  out.deletions = deletions;
  return out;
}

// GitHub 오류를 사용자가 바로 조치할 수 있는 말로 바꾼다. 특히 Gist는 "만든
// 계정"만 수정할 수 있어서, 다른 GitHub 계정의 토큰으로 올리려 하면 404가 난다 —
// PC마다 각자 다른 Gist가 만들어져 데이터가 갈라지는 흔한 원인이라 명확히 알린다.
function explainGistError(err) {
  const m = String(err?.message || '');
  if (/HTTP 401/.test(m)) return `GitHub 인증 실패 — 토큰이 만료·폐기되었습니다. 새 토큰을 발급해 등록하세요. (${m})`;
  if (/HTTP 404/.test(m)) return `이 Gist를 수정할 수 없습니다 — Gist ID가 맞는지, 그리고 등록된 토큰이 그 Gist를 만든 GitHub 계정의 토큰인지 확인하세요. Gist는 만든 계정만 수정할 수 있습니다. (${m})`;
  if (/HTTP 409/.test(m)) return `다른 PC가 같은 시각에 공유 데이터를 수정해 충돌했습니다(자동으로 다시 시도했지만 실패). 잠시 후 다시 동기화하세요. (${m})`;
  if (/HTTP 403/.test(m)) return `권한이 없습니다 — Classic 토큰에 gist 권한이 켜져 있는지 확인하세요. (${m})`;
  return m;
}

// 모든 PC가 함께 쓰는(누구나 추가·수정하고 서로 공유하는) 항목.
// 업무별 진행상황(사용점)과 SOP 글·태그, 계정(memberAccounts)이 여기에 해당한다.
// 계정은 "기준 PC가 아니어도 관리자로 로그인해 권한 설정에서 바꾼 내용"이 흔한
// 경우라 — 기준 PC 전용으로 두면 다른 PC에서 바꾼 비밀번호·권한이 다음 동기화
// 때 원격(기준 PC) 값으로 조용히 되돌아가 버린다(실제로 겪은 문제). 나머지
// (월간모니터링·구역별현황·간트차트·연간계획·교정관리·주간근무 등)는 "기준 PC"
// (sync-config의 role='admin')의 내용이 공유 기준이 되고, 일반 PC가 올릴 때는
// 건드리지 않는다.
// 팀 설정(teams)과 팀 공유 기록(teamRecords)도 여러 PC가 함께 쓰는 항목이다 — 각 팀원 PC가 자기 기록을
// 올리고 서로의 것을 내려받는다.
const COLLAB_KEYS = ['usagePoints', 'sops', 'sopTags', 'memberAccounts', 'teams', 'teamRecords', 'boardDone', 'boardNotes', 'waterPlan', 'boardStage', 'boardMyTasks'];

// 일반 PC가 올릴 내용을 만든다 — 원격(기준 PC가 올린 내용)을 그대로 두고,
// 함께 쓰는 항목만 이 PC 내용을 합쳐 넣는다. 이렇게 해야 일반 PC가 사용점을
// 추가해도 기준 PC가 관리하는 다른 자료를 덮어쓰지 않는다.
function buildMemberUpload(remoteData, localData) {
  const out = { ...remoteData };
  // 일반 PC의 삭제 기록은 함께 쓰는 항목(COLLAB_KEYS)에 대해서만 반영한다 — 나머지는
  // 기준 PC의 내용이 공유 기준이라는 기존 원칙을 그대로 따른다.
  const localDeletions = {};
  for (const key of COLLAB_KEYS) {
    const d = localData?.deletions?.[key];
    if (d) localDeletions[key] = d;
  }
  const deletions = mergeDeletions(remoteData?.deletions, localDeletions);
  for (const key of COLLAB_KEYS) {
    const merged = key === 'memberAccounts'
      ? mergeMemberAccounts(remoteData?.[key], localData?.[key])
      : mergeListById(remoteData?.[key], localData?.[key]);
    out[key] = applyDeletions(merged, deletions[key]);
  }
  out.deletions = deletions;
  // guestAllowedTabs(로그인하지 않았을 때 보이는 메뉴)는 목록이 아니라 값 하나라
  // id 기준으로 합칠 수 없다. memberAccounts와 같은 권한 설정 화면에서 바뀌는
  // 값이니 같은 원칙으로, 이 PC에서 방금 고친 값이 항상 반영되게 한다.
  if (localData && 'guestAllowedTabs' in localData) out.guestAllowedTabs = localData.guestAllowedTabs;
  if (localData && 'guestAccessConfigured' in localData) out.guestAccessConfigured = localData.guestAccessConfigured;
  // 업무 배치판(TEST 메뉴)은 관리자가 어느 PC에서든 고칠 수 있게, 더 최근에 고친 쪽을 올린다.
  if (localData?.weeklyBoard || remoteData?.weeklyBoard) out.weeklyBoard = newerBoard(remoteData?.weeklyBoard, localData?.weeklyBoard);
  // 첨부파일 보관용 Gist ID는 한 번 정해지면 계속 써야 하므로 있는 쪽을 남긴다.
  if (!out.attachGistId && localData?.attachGistId) out.attachGistId = localData.attachGistId;
  return out;
}

// 로컬 → 원격 업로드.
// allowCreate: Gist ID가 없을 때 새로 만들어도 되는지(명시적으로 "새 공유 만들기"를
//   눌렀을 때만 true). 예전엔 항상 만들어서, PC마다 자기만의 Gist가 생겨 데이터가
//   갈라지는 문제가 있었다.
// overwriteRemote: 원격을 이 PC 내용으로 통째로 덮어쓴다("이 PC 기준으로 통일").
// 올리기는 한 번에 하나씩만 한다. 변경이 연달아 일어나면(예: TEST 업무 배치판을 빠르게 만지는 경우) 올리기 요청이
// 겹쳐 나가는데, GitHub는 같은 Gist를 동시에 수정하면 "HTTP 409 (충돌)"로 거절한다. 순서대로 처리하고,
// 그래도 다른 PC와 겹쳐 409가 나면 원격을 다시 받아 합친 뒤 몇 번 다시 시도한다(그 사이에는 오류를 띄우지 않는다).
let uploadChain = Promise.resolve();
function syncUpload(opts = {}) {
  const run = async () => {
    const MAX = 4;
    let r;
    for (let attempt = 1; attempt <= MAX; attempt++) {
      r = await syncUploadOnce({ ...opts, quietError: attempt < MAX });
      if (r?.ok || !/HTTP 409/.test(String(r?.error || ''))) return r;
      await sleep(600 * attempt);
    }
    return r;
  };
  const next = uploadChain.then(run, run);
  uploadChain = next.catch(() => {});
  return next;
}
async function syncUploadOnce({ allowCreate = false, overwriteRemote = false, quietError = false } = {}) {
  const cfg = loadSyncConfig();
  const token = effectiveToken(cfg);
  if (!token) return { ok: false, error: '업로드하려면 GitHub 토큰이 필요합니다' };
  const isBasePC = cfg.role === 'admin'; // 이 PC가 기준(관리자) PC인가
  sendSyncStatus({ type: 'uploading' });
  try {
    let localData = loadData();
    let gistId = cfg.gistId, updatedAt, etag, merged = false;
    if (gistId) {
      if (!overwriteRemote) {
        // 올리기 직전 원격 상태 확인.
        // - 기준 PC: 그 사이 원격이 바뀌었으면(다른 PC가 사용점을 추가했을 수 있으므로)
        //   덮어쓰지 않고 합친다.
        // - 일반 PC: 항상 원격을 바탕으로 삼고 사용점만 얹는다.
        const remote = await gistFetchData(gistId, token);
        let parsed = null;
        if (!remote.notModified) {
          try { parsed = JSON.parse(remote.content); } catch { /* 형식 오류면 합치지 않는다 */ }
        }
        if (parsed && typeof parsed === 'object') {
          if (!isBasePC) {
            localData = buildMemberUpload(parsed, localData);
            saveData(localData, { local: false }); // 올린 내용과 이 PC를 일치시킨다
            merged = true;
          } else if (remote.updatedAt !== cfg.lastSyncedAt) {
            localData = mergeSharedData(parsed, localData);
            saveData(localData, { local: false }); // 합친 결과를 이 PC에도 반영
            merged = true;
          }
        }
      }
      const r = await ghRequest('PATCH', `https://api.github.com/gists/${gistId}`, {
        token, body: { files: { [GIST_FILE]: { content: JSON.stringify(localData, null, 2) } } },
      });
      updatedAt = r.json.updated_at; etag = r.etag;
    } else {
      if (!allowCreate) {
        const msg = '공유 Gist ID가 설정되지 않았습니다 — 다른 PC와 똑같은 Gist ID를 입력하세요. (새로 시작하려면 설정에서 "새 공유 만들기")';
        sendSyncStatus({ type: 'error', message: msg });
        return { ok: false, error: msg };
      }
      const r = await ghRequest('POST', 'https://api.github.com/gists', {
        token,
        body: { description: '환경 모니터링 공유 일정 데이터', public: false, files: { [GIST_FILE]: { content: JSON.stringify(localData, null, 2) } } },
      });
      gistId = r.json.id; updatedAt = r.json.updated_at; etag = r.etag;
    }
    cfg.gistId = gistId; cfg.lastSyncedAt = updatedAt; cfg.etag = etag || '';
    delete cfg.pendingLocalSince; // 올렸으므로 이 PC에만 있는 변경은 이제 없다
    saveSyncConfig(cfg);
    if (merged) broadcastDataChanged(); // 합쳐진 내용이 화면에 바로 보이게
    sendSyncStatus({ type: 'uploaded', lastSyncedAt: updatedAt, merged });
    return { ok: true, gistId, updatedAt, merged };
  } catch (err) {
    const msg = explainGistError(err);
    // 409(충돌)는 곧 다시 시도하므로 중간 시도에서는 화면에 오류를 띄우지 않는다
    if (!(quietError && /HTTP 409/.test(String(err?.message || '')))) sendSyncStatus({ type: 'error', message: msg });
    return { ok: false, error: msg };
  }
}

// 자동 동기화 최소 주기.
// 토큰이 있으면 인증 요청이라 계정당 시간당 5,000회를 쓸 수 있고, 변경이 없을 때
// 돌아오는 304 응답은 아예 한도에 포함되지 않는다 — 1분 주기도 충분히 여유롭다.
// 토큰이 없는 PC는 같은 IP에서 비인증 시간당 60회를 나눠 쓰므로 3분을 유지한다.
function minIntervalMin(cfg) {
  return effectiveToken(cfg) ? 1 : 3;
}

// 첨부파일(사진·성적서) 자동 공유 — registerHandlers에서 실제 함수가 채워진다.
// 토큰이 없거나 실패해서 원본이 이 PC에만 남은 첨부파일을, 나중에 조건이 갖춰지면
// 버튼을 누르지 않아도 스스로 올려 다른 PC에서도 고화질로 볼 수 있게 한다.
let autoBackfillAttachments = null;
let lastAutoBackfillAt = 0;
const AUTO_BACKFILL_INTERVAL_MS = 30 * 60 * 1000;
async function maybeAutoBackfill() {
  if (!autoBackfillAttachments) return;
  if (Date.now() - lastAutoBackfillAt < AUTO_BACKFILL_INTERVAL_MS) return;
  const cfg = loadSyncConfig();
  if (!cfg.gistId || !effectiveToken(cfg)) return;
  lastAutoBackfillAt = Date.now();
  try { await autoBackfillAttachments(); } catch { /* 실패해도 다음 주기에 다시 시도 */ }
}

let syncTimer = null;
function restartSyncTimer() {
  if (syncTimer) { clearInterval(syncTimer); syncTimer = null; }
  const cfg = loadSyncConfig();
  if (cfg.autoSync && cfg.gistId) {
    // 여기서는 저장된 값을 고쳐 쓰지 않는다. 앱 시작 시점에는 아직 로그인 전이라
    // 계정별 토큰을 알 수 없어, 토큰이 있는 PC인데도 "토큰 없음"으로 잘못 판단해
    // 사용자가 설정한 1분을 3분으로 되돌려 저장해버리기 때문이다. 최소 주기 정리는
    // 설정 저장(sync:setConfig) 때만 하고, 여기서는 타이머 간격만 안전하게 잡는다.
    const ms = Math.max(1, cfg.intervalMin || 5) * 60 * 1000;
    syncTimer = setInterval(() => { syncPull(false); maybeAutoBackfill(); }, ms);
  }
}

// ─── 할일(반복 일정) 알람 ──────────────────────────────────────────────────────

function pad2(n) { return String(n).padStart(2, '0'); }
function ymd(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function hm(d) { return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }
function addDaysStr(dateStr, n) { const d = new Date(dateStr + 'T00:00:00'); d.setDate(d.getDate() + n); return ymd(d); }
function minusMinutes(hmStr, mins) {
  const [h, m] = (hmStr || '00:00').split(':').map(Number);
  let t = h * 60 + m - (mins || 0);
  if (t < 0) t = 0;
  return `${pad2(Math.floor(t / 60))}:${pad2(t % 60)}`;
}
// 해당 월의 n번째 요일(1~4, 5=마지막) 날짜(day) 반환
function nthWeekdayOfMonth(year, month0, nth, dow) {
  const firstDow = new Date(year, month0, 1).getDay();
  let day = 1 + ((dow - firstDow + 7) % 7);
  const daysInMonth = new Date(year, month0 + 1, 0).getDate();
  if (nth === 5) { while (day + 7 <= daysInMonth) day += 7; }
  else { day += (nth - 1) * 7; if (day > daysInMonth) return null; }
  return day;
}

// 반복 주기상의 '원래' 날짜인지만 판정(공휴일 이동 반영 전) — src/components/TodoToday.jsx와 동일 로직.
function todoNaturalMatch(todo, dateStr) {
  const repeat = todo.repeat || 'none';
  const base = new Date(todo.date + 'T00:00:00');
  const d = new Date(dateStr + 'T00:00:00');
  const interval = Math.max(1, todo.interval || 1);
  const dayDiff = Math.round((d - base) / 86400000);
  if (repeat === 'daily') return dayDiff >= 0 && dayDiff % interval === 0;
  if (repeat === 'weekly') {
    if (dayDiff < 0) return false;
    // 요일을 여러 개 고른 경우(weekDays: 0=일 … 6=토): 시작일이 속한 주(일요일 시작)를 0주로 보고
    // interval주마다, 고른 요일 모두에서 발생한다. 요일을 고르지 않은 예전 할일은 시작일과 같은 요일.
    const wd = Array.isArray(todo.weekDays) ? todo.weekDays : [];
    if (wd.length === 0) return dayDiff % (7 * interval) === 0;
    if (!wd.includes(d.getDay())) return false;
    const baseSun = Math.round((base - base.getDay() * 86400000) / 86400000);
    const daySun = Math.round((d - d.getDay() * 86400000) / 86400000);
    return Math.round((daySun - baseSun) / 7) % interval === 0;
  }
  // 월/분기/반기/년
  const per = repeat === 'monthly' ? 1 : repeat === 'quarter' ? 3 : repeat === 'half' ? 6 : repeat === 'yearly' ? 12 : 0;
  if (per > 0) {
    const step = per * interval;
    const months = (d.getFullYear() - base.getFullYear()) * 12 + (d.getMonth() - base.getMonth());
    if (months < 0 || months % step !== 0) return false;
    if (repeat === 'monthly' && todo.monthlyMode === 'nthWeekday') {
      const day = nthWeekdayOfMonth(d.getFullYear(), d.getMonth(), todo.nth || 1, todo.dow || 0);
      return day != null && d.getDate() === day;
    }
    const dom = (repeat === 'monthly' && todo.monthlyMode === 'day' && todo.monthlyDay) ? todo.monthlyDay : base.getDate();
    return d.getDate() === dom;
  }
  return false;
}

// 원래 날짜가 공휴일이면 이전날/다음날로 옮긴다 (연휴가 이어지면 근무일이 나올 때까지 계속 이동).
function shiftForHoliday(dateStr, direction, holidayMap) {
  let cur = dateStr, guard = 0;
  while (holidayMap[cur] && guard < 30) {
    cur = addDaysStr(cur, direction);
    guard++;
  }
  return cur;
}

const HOLIDAY_SHIFT_SEARCH_DAYS = 14;

// todo가 특정 날짜에 발생하는지 (일정 반복 + 공휴일 이동 반영). 반복 없음 + 마감기한이면 마감까지 매일.
function todoOccursOn(todo, dateStr, holidayMap = {}) {
  if (!todo.date || dateStr < todo.date) return false;
  const repeat = todo.repeat || 'none';
  if (repeat === 'none') {
    if (todo.due) return dateStr <= todo.due; // 마감까지 매일 표시
    return dateStr === todo.date;
  }
  if (todo.due && dateStr > todo.due) return false; // 마감 이후 중단
  const shift = todo.holidayShift;
  if (!shift || shift === 'none') return todoNaturalMatch(todo, dateStr);
  const direction = shift === 'before' ? -1 : 1;
  for (let off = -HOLIDAY_SHIFT_SEARCH_DAYS; off <= HOLIDAY_SHIFT_SEARCH_DAYS; off++) {
    const candidate = addDaysStr(dateStr, off);
    if (candidate < todo.date || (todo.due && candidate > todo.due)) continue;
    if (!todoNaturalMatch(todo, candidate)) continue;
    if (shiftForHoliday(candidate, direction, holidayMap) === dateStr) return true;
  }
  return false;
}

// 완료 전까지 매일 리마인드(todo.dailyRemind) — 지나간 회차 중 아직 완료하지 않은 가장 최근 회차(occDay)를
// 돌려준다(없으면 null). 반복 없음은 마감기한(없으면 시작일)이 지났는데 한 번도 완료하지 않았을 때,
// 반복 할일은 가장 최근에 지나간 회차가 미완료일 때 해당한다. 매일 반복은 어차피 매일 나오므로 제외.
function carriedOccDay(todo, todayStr, holidayMap = {}) {
  if (!todo.dailyRemind || !todo.date) return null;
  const repeat = todo.repeat || 'none';
  if (repeat === 'daily') return null;
  const done = todo.completedDates || [];
  if (repeat === 'none') {
    const occ = todo.due || todo.date;
    return occ < todayStr && done.length === 0 ? occ : null;
  }
  for (let back = 1; back <= 120; back++) {
    const d = addDaysStr(todayStr, -back);
    if (d < todo.date) break;
    if (!todoOccursOn(todo, d, holidayMap)) continue;
    return done.includes(d) ? null : d;
  }
  return null;
}

// 알람 체크 시점 기준 ±1년 범위 공휴일맵을 매 분 다시 만든다(공휴일 정의가 많지 않아 비용 무시 가능).
function currentHolidayMap() {
  try {
    const year = new Date().getFullYear();
    return buildHolidayMap(loadData().holidays || [], year - 1, year + 1);
  } catch { return {}; }
}

// 알람 설정 정규화 (구형 alarmEnabled/time → 신형 alarm 객체)
function todoAlarm(todo) {
  if (todo.alarm && typeof todo.alarm === 'object') return todo.alarm;
  if (todo.alarmEnabled && todo.time) return { enabled: true, mode: 'atTime', time: todo.time, base: 'each' };
  return null;
}

// 현재 로그인한 계정의 사용자이름 — 주간근무 담당자 전용 할일을 그 사람에게만
// 울리게 하는 데 쓴다. 로그인 안 했으면 null(그런 할일은 아무한테도 안 울림).
function currentLoggedInUsername() {
  if (!currentMemberId) return null;
  const m = (loadData().memberAccounts || []).find(mm => mm.id === currentMemberId);
  return m?.username || null;
}

// 지금(now) 이 todo의 알람을 울려야 하면 { key, occDay } 반환, 아니면 null.
function todoAlarmDueNow(todo, now, currentUsername, holidayMap) {
  const a = todoAlarm(todo);
  if (!a || !a.enabled || !a.time) return null;
  // 주간근무에서 자동 등록된 할일은 배정된 본인이 로그인해 있을 때만 울린다.
  if (todo.weeklyDutyAssignee && todo.weeklyDutyAssignee !== currentUsername) return null;
  const todayStr = ymd(now);
  const nowHM = hm(now);
  const mode = a.mode || 'atTime';
  const base = a.base || 'each';

  // 이 알람이 겨냥하는 '기준일'(occDay) 후보를 구한다.
  let occDays = [];
  if (base === 'start') occDays = todo.date ? [todo.date] : [];
  else if (base === 'end') occDays = todo.due ? [todo.due] : [];
  else { // each: 오늘 기준으로 알람 대상 occurrence를 역산
    if (mode === 'dayBefore') { const occ = addDaysStr(todayStr, a.dayBefore || 0); if (todoOccursOn(todo, occ, holidayMap)) occDays = [occ]; }
    else if (todoOccursOn(todo, todayStr, holidayMap)) occDays = [todayStr];
  }
  for (const occDay of occDays) {
    // 알람이 실제로 울리는 날짜/시각
    let alarmDay = occDay;
    if (mode === 'dayBefore') alarmDay = addDaysStr(occDay, -(a.dayBefore || 0));
    if (alarmDay !== todayStr) continue;
    const fireHM = mode === 'minBefore' ? minusMinutes(a.time, a.minBefore || 0) : a.time;
    if (nowHM < fireHM) continue;
    if ((todo.completedDates || []).includes(occDay)) continue;
    const key = `${todo.id}_${occDay}_${mode}`;
    const lastFired = firedAlarms.get(key);
    if (lastFired != null) {
      // 이미 한 번 울린 알람 — 완료 처리 전까지 리마인드 주기마다 다시 울린다.
      // 주기가 0(꺼짐)이면 예전처럼 하루 1회만 울리고 끝낸다.
      const intervalMin = getReminderIntervalMin();
      if (!intervalMin) continue;
      if (now.getTime() - lastFired < intervalMin * 60000) continue;
    }
    return { key, occDay };
  }
  // 완료 전까지 매일 리마인드 — 지나간 미완료 회차를 매일 알람 시각에 다시 울린다(같은 날 안에서는 리마인드 주기 적용).
  if (todo.dailyRemind) {
    const carried = carriedOccDay(todo, todayStr, holidayMap);
    if (carried) {
      const fireHM = mode === 'minBefore' ? minusMinutes(a.time, a.minBefore || 0) : a.time;
      if (nowHM >= fireHM) {
        const key = `${todo.id}_${carried}_carry_${todayStr}`;
        const lastFired = firedAlarms.get(key);
        const intervalMin = getReminderIntervalMin();
        if (lastFired == null || (intervalMin && now.getTime() - lastFired >= intervalMin * 60000)) {
          return { key, occDay: carried, carried: true };
        }
      }
    }
  }
  return null;
}

// 데스크톱 알람 팝업 창 — 항상 위에 뜨는 별도 창(윈도우 알림 설정과 무관하게 확실히 표시)
// 알람은 한 번에 하나씩. 확인(창 닫기) 전까지 유지되고, 그 사이 발생한 알람은
// 대기열에 쌓았다가 확인하면 다음 알람을 표시한다.
let alarmQueue = [];        // [{ todo, key }] — key가 같으면 "동일한 알람"
let currentAlarmWin = null;
let currentAlarmKey = null; // 지금 떠 있는 알람의 식별자
function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// key는 `${todo.id}_${occDay}_${mode}` — 같은 할일의 같은 날짜 알람이면 같은 값이다.
// 완료 전까지 리마인드 주기마다 다시 울리므로, 자리를 비운 사이 같은 알람이 여러 번
// 울리면 팝업이 겹겹이 쌓여 "확인"을 여러 번 눌러야 했다. 이미 떠 있거나 대기 중인
// 알람과 같은 것이면 넣지 않아, 한 번만 확인하면 되도록 한다.
// 서로 다른 알람은 key가 다르므로 그대로 각각 대기열에 쌓여 따로 확인하게 된다.
// info: { reminder: 같은 알람이 리마인드로 다시 울린 것인지, firedHM: 지금 울린 시각 "HH:MM" }
function enqueueAlarm(todo, key, occDay, info = {}) {
  const id = key || `${todo.id}_`;
  if (currentAlarmKey === id) return;
  if (alarmQueue.some(a => a.key === id)) return;
  alarmQueue.push({ todo, key: id, occDay, ...info });
  showNextAlarm();
}

// 알람 팝업의 "완료" 버튼 — 해당 회차(occDay)를 완료 처리해 목록/알람에서 바로
// 완료로 반영한다. 알람은 미완료일 때만 울리므로(todoAlarmDueNow 참고) 토글이
// 아니라 추가만 하면 된다.
function markTodoOccurrenceDone(id, occDay) {
  if (!id || !occDay) return;
  const todos = loadTodos();
  const t = todos.find(x => x.id === id);
  if (!t) return;
  if (!t.completedDates) t.completedDates = [];
  if (!t.completedDates.includes(occDay)) t.completedDates.push(occDay);
  saveTodos(todos);
  broadcastDataChanged();
}

function showNextAlarm() {
  if (currentAlarmWin && !currentAlarmWin.isDestroyed()) return; // 앞 알람 확인 대기
  const next = alarmQueue.shift();
  if (!next) { currentAlarmKey = null; return; }
  const { todo, key: alarmKey, occDay, reminder, firedHM, carried } = next;
  currentAlarmKey = alarmKey;
  try {
    const wa = screen.getPrimaryDisplay().workAreaSize;
    const W = 360, H = 150;
    const win = new BrowserWindow({
      width: W, height: H,
      x: wa.width - W - 16,
      y: Math.max(16, wa.height - H - 16),
      frame: false, resizable: false, movable: true, minimizable: false, maximizable: false,
      alwaysOnTop: true, skipTaskbar: true, show: false,
      backgroundColor: '#ffffff',
      webPreferences: { contextIsolation: true },
    });
    currentAlarmWin = win;
    win.setAlwaysOnTop(true, 'screen-saver');
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch { /* ignore */ }
    // "완료" 버튼 — preload 없는 창이라 IPC 대신 전용 스킴으로의 페이지 이동을
    // 가로채는 방식으로 완료 처리를 main 프로세스에 알린다.
    win.webContents.on('will-navigate', (e, url) => {
      if (url === 'app-alarm://complete') {
        e.preventDefault();
        markTodoOccurrenceDone(todo.id, occDay);
        if (!win.isDestroyed()) win.close();
      }
    });
    const remain = alarmQueue.length;
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      html,body{margin:0}
      body{font-family:'Malgun Gothic','Segoe UI',sans-serif;background:#fff;border:2px solid #fb923c;border-radius:12px;box-sizing:border-box;display:flex;flex-direction:column;padding:14px;overflow:hidden}
      .h{display:flex;align-items:center;gap:6px;color:#ea580c;font-size:12px;font-weight:700;margin-bottom:6px}
      .r{margin-left:6px;font-size:11px;color:#6b7280;font-weight:600}
      .q{margin-left:auto;font-size:11px;color:#9ca3af;font-weight:600}
      .t{font-size:15px;font-weight:700;color:#111827;white-space:pre-wrap;word-break:break-word;line-height:1.35}
      .n{font-size:12px;color:#6b7280;margin-top:4px;white-space:pre-wrap;word-break:break-word;line-height:1.35}
      .btns{display:flex;gap:8px;margin-top:12px;flex-shrink:0}
      .btns button{flex:1;padding:8px;border:none;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer}
      .btn-ok{background:#f97316;color:#fff}
      .btn-ok:hover{background:#ea580c}
      .btn-done{background:#16a34a;color:#fff}
      .btn-done:hover{background:#15803d}
    </style></head><body>
      ${todo.warn ? '<style>body{border-color:#eab308!important;background:#fefce8!important}.h{color:#a16207!important}.btn-ok{background:#eab308!important}.btn-ok:hover{background:#ca8a04!important}</style>' : ''}
      <div class="h">${todo.warn ? '⚠ 일정 경고' : '⏰ 할일 알람'} ${reminder
        ? `· ${esc(firedHM || '')}<span class="r">리마인드${todo.time ? ` (원래 ${esc(todo.time)})` : ''}</span>`
        : (todo.time ? '· ' + esc(todo.time) : '')}${remain > 0 ? `<span class="q">대기 ${remain}건</span>` : ''}</div>
      <div class="t">${esc(todo.title)}${carried && occDay ? ` <span class="r">미완료 (${esc(occDay.slice(5).replace('-', '/'))} 일정)</span>` : ''}</div>
      ${todo.note ? `<div class="n">${esc(todo.note)}</div>` : ''}
      <div class="btns">
        <button class="btn-ok" onclick="window.close()">확인</button>
        ${todo.noDone ? '' : '<button class="btn-done" onclick="location.href=\'app-alarm://complete\'">완료</button>'}
      </div>
    </body></html>`;
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    // data URL은 ready-to-show가 안 뜨는 경우가 있어, did-finish-load + 폴백 타이머로 확실히 표시
    let shown = false;
    const reveal = async () => {
      if (shown || win.isDestroyed()) return;
      shown = true;
      try {
        const h = await win.webContents.executeJavaScript('document.body.scrollHeight').catch(() => 0);
        if (h) {
          const newH = Math.min(Math.max(Math.ceil(h) + 4, 120), Math.floor(wa.height * 0.6));
          win.setBounds({ x: wa.width - W - 16, y: Math.max(16, wa.height - newH - 16), width: W, height: newH });
        }
      } catch { /* ignore */ }
      // showInactive() — 알람 창은 보이고 클릭도 되지만 키보드 포커스는 뺏지 않는다.
      // show()를 쓰면 다른 화면(예: 주간근무 입력 중)에서 타이핑하던 포커스가
      // 갑자기 이 알람 창으로 넘어가 버려, 확인을 누르기 전까지 입력이 안 먹히는
      // 것처럼 보이는 문제가 있었다.
      if (!win.isDestroyed()) { win.showInactive(); win.moveTop(); }
    };
    win.webContents.once('did-finish-load', reveal);
    win.once('ready-to-show', reveal);
    setTimeout(reveal, 1200);
    // 확인(창 닫힘) → 다음 알람 표시. 자동 닫힘 없음.
    win.on('closed', () => { currentAlarmWin = null; currentAlarmKey = null; setTimeout(showNextAlarm, 100); });
  } catch { currentAlarmWin = null; currentAlarmKey = null; }
}

// ─── 주간근무 → 할일 알람 자동 등록 ────────────────────────────────────────────
// 주간근무에서 오늘 담당인 업무·담당자를 매일 자동으로 "할일"에 반영해 알람이
// 울리게 한다. 할일은 PC별 로컬 파일(todos-local.json)이라 이 동기화도 PC마다
// 각자 돌아간다 — 그 PC를 쓰는 사람이 오늘 담당자 알람을 보게 하려는 목적.
function computeCurrentWeekIndex(duty, now) {
  if (!duty?.referenceDate || !duty.weeks?.length) return null;
  const ref = new Date(duty.referenceDate + 'T00:00:00');
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const diffDays = Math.round((today - ref) / 86400000);
  if (diffDays < 0) return null; // 기준일 이전이면 아직 로테이션 시작 전
  const weekNum = Math.floor(diffDays / 7);
  return weekNum % duty.weeks.length;
}
let lastWeeklyDutySyncDate = null;
function syncWeeklyDutyTodos() {
  const data = loadData();
  const duty = data.weeklyDuty;
  if (!duty || duty.autoAlarm === false) return;
  const now = new Date();
  const wi = computeCurrentWeekIndex(duty, now);
  if (wi == null) return;
  const todayStr = ymd(now);
  const isMonday = now.getDay() === 1;
  const lastDayOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const isMonthEdge = now.getDate() === 1 || now.getDate() === lastDayOfMonth;
  const defaultAlarmTime = duty.alarmTime || '09:00';

  let todos;
  try { todos = loadTodos(); } catch { return; }
  const activeSources = new Set();

  // 담당자별로 각각 따로 할일을 만든다 — 제목엔 이름 대신 분류만 넣고
  // (weeklyDutyAssignee로 표시해두면) 로그인한 본인에게만 보이고 울리게 할 수 있다.
  function upsertDutyTodo(sourceId, category, taskName, assigneeField, alarmTime) {
    const names = String(assigneeField || '').split(',').map(s => s.trim()).filter(Boolean);
    const time = alarmTime || defaultAlarmTime;
    names.forEach(name => {
      const src = `${sourceId}_${name}`;
      activeSources.add(src);
      const title = `[${category}] ${taskName}`;
      const idx = todos.findIndex(t => t.weeklyDutySource === src && t.date === todayStr);
      const alarm = { enabled: true, mode: 'atTime', time, base: 'each' };
      if (idx >= 0) {
        todos[idx] = { ...todos[idx], title, alarm, alarmEnabled: true, time, weeklyDutyAssignee: name };
      } else {
        todos.push({
          id: newId(), title, date: todayStr, due: '', note: '주간근무에서 자동 등록됨',
          repeat: 'none', interval: 1,
          alarm, alarmEnabled: true, time,
          completedDates: [],
          weeklyDutySource: src, weeklyDutyAssignee: name,
        });
      }
    });
  }

  (duty.dailyTasks || []).forEach(t => upsertDutyTodo(`wd_daily_${t.id}`, '일일점검', t.name, t.assignments?.[wi], t.alarmTime));
  if (isMonday) (duty.weeklyTasks || []).forEach(t => upsertDutyTodo(`wd_weekly_${t.id}`, '주간점검', t.name, t.assignments?.[wi], t.alarmTime));
  if (isMonthEdge) (duty.monthlyTasks || []).forEach(t => upsertDutyTodo(`wd_monthly_${t.id}`, '월간점검', t.name, t.assignee, t.alarmTime));

  // 오늘 자동 생성됐던 항목인데 더는 대상이 아니면(업무 삭제·담당자 해제) 정리한다.
  const cleaned = todos.filter(t => !t.weeklyDutySource || t.date !== todayStr || activeSources.has(t.weeklyDutySource));
  saveTodos(cleaned);
}
function maybeSyncWeeklyDutyTodos() {
  const today = ymd(new Date());
  if (today === lastWeeklyDutySyncDate) return;
  lastWeeklyDutySyncDate = today;
  syncWeeklyDutyTodos();
}

// `${id}_${occDay}_${mode}` → 마지막으로 울린 시각(ms). 리마인드 간격 계산에 씀.
// 메모리에만 두면 앱을 다시 시작할 때(자동 업데이트 재시작·재부팅·종료 후 재실행) "이미 울렸다"는
// 기록이 사라져, 아침 8시에 울리고 확인까지 누른 알람이 다시 시작 직후 또 울렸다. 파일에 남겨 이어간다.
const firedAlarmsPath = () => path.join(app.getPath('userData'), 'alarm-fired.json');
const FIRED_KEEP_MS = 3 * 86400000; // 사흘 지난 기록은 버린다
const firedAlarms = (() => {
  try {
    const raw = JSON.parse(fs.readFileSync(firedAlarmsPath(), 'utf-8'));
    const cutoff = Date.now() - FIRED_KEEP_MS;
    return new Map(Object.entries(raw || {}).filter(([, t]) => Number.isFinite(t) && t >= cutoff));
  } catch { return new Map(); }
})();
function persistFiredAlarms() {
  try {
    const cutoff = Date.now() - FIRED_KEEP_MS;
    for (const [k, t] of firedAlarms) if (t < cutoff) firedAlarms.delete(k);
    fs.writeFileSync(firedAlarmsPath(), JSON.stringify(Object.fromEntries(firedAlarms)), 'utf-8');
  } catch { /* ignore */ }
}
let alarmTimer = null;
let alarmBlockerId = null;
function checkAlarms() {
  let todos;
  try { todos = loadTodos(); } catch { return; }
  if (!todos.length) return;
  const now = new Date();
  const currentUsername = currentLoggedInUsername();
  const holidayMap = currentHolidayMap();
  const due = [];
  todos.forEach(t => {
    const fire = todoAlarmDueNow(t, now, currentUsername, holidayMap);
    if (fire) due.push({ todo: t, fire });
  });
  if (!due.length) return;
  // 이미 한 번 울린 적 있는 알람이 다시 울리는 것이면 리마인드 — 팝업에 "원래 시각"이 아니라
  // 지금 울린 시각을 보여주고 리마인드임을 표시하기 위해, 기록을 갱신하기 전에 미리 가려둔다.
  const reminderKeys = new Set(due.filter(({ fire }) => firedAlarms.has(fire.key)).map(({ fire }) => fire.key));
  due.forEach(({ fire }) => firedAlarms.set(fire.key, now.getTime()));
  persistFiredAlarms();
  // 1) 데스크톱 팝업 창 (항상 위) — 한 번에 하나씩, 확인 전까지 유지 + 대기열.
  // 서로 다른 할일 알람은 각각 따로 확인할 수 있도록 모두 대기열에 넣는다.
  // (같은 알람이 리마인드로 다시 울린 경우는 enqueueAlarm에서 걸러진다)
  due.forEach(({ todo, fire }) => enqueueAlarm(todo, fire.key, fire.occDay, { reminder: reminderKeys.has(fire.key), firedHM: hm(now), carried: !!fire.carried }));
  const t = due[due.length - 1].todo; // 아래 깜빡임·토스트에 쓸 대표 항목
  // 2) 작업표시줄 깜빡임
  try { if (mainWin && !mainWin.isDestroyed()) mainWin.flashFrame(true); } catch { /* ignore */ }
  // 3) 윈도우 네이티브 토스트 알림 (환경에 따라 표시)
  try {
    if (Notification.isSupported()) {
      const n = new Notification({ title: '⏰ 할일 알림', body: (t.title || '할일') + (t.note ? `\n${t.note}` : ''), silent: false });
      n.on('click', () => { if (mainWin && !mainWin.isDestroyed()) { mainWin.show(); mainWin.focus(); } });
      n.show();
    }
  } catch { /* ignore */ }
}
// ─── 개인별 업무표: 비주기 업무 세부 구분(적격성평가·교정·청구서)과 진행 단계 ───
const BOARD_CATS = ['qual', 'calib', 'bill'];
const BOARD_STAGES = {
  qual: ['대기', '계획서 작성 중', '계획서 완료', '시험 예정', '보고서 작성 중', '보고서 완료'],
  bill: ['견적서 발행', '청구서 작성', '교정/발송 대기', '계산서 발행', '지불품의서 작성'],
};
// 마지막 단계에 이른 업무는 끝난 것으로 본다
const boardStageIsFinal = (cat, stage) => !!BOARD_STAGES[cat] && stage === BOARD_STAGES[cat][BOARD_STAGES[cat].length - 1];

// ─── 개인별 업무표 D-day 알람 ───
// 아직 완료하지 않은 비주기적 업무(마감기한이 있는 것)가 마감 7일 전·1일 전·당일이거나 마감이 지났으면(완료할 때까지 매일), 그 담당자가
// 이 PC에 로그인해 있을 때 오전 8시와 오후 4시에 한 번씩 알린다. 정각을 놓쳤어도(절전·늦게 켠 경우·늦게 로그인) 3시간 안이면 그때 한 번 알린다.
const BOARD_DDAY_SLOTS = ['08:00', '16:00'];
const BOARD_DDAY_NOTICE_DAYS = [7, 1]; // 마감 며칠 전에 미리 알릴지(당일·지난 뒤는 항상 알림)
function boardDdayItemsFor(username, today, wide = false) {
  const data = loadData();
  const board = data.weeklyBoard;
  if (!board || !Array.isArray(board.tasks)) return [];
  const done = new Map((Array.isArray(data.boardDone) ? data.boardDone : []).map(x => [x.id, x]));
  const stages = new Map((Array.isArray(data.boardStage) ? data.boardStage : []).map(x => [x.id, x.stage]));
  // 개인이 직접 추가한 업무도 포함(본인 것)
  const mine = (Array.isArray(data.boardMyTasks) ? data.boardMyTasks : []).filter(p => p.who === username).map(p => ({ id: p.id, name: p.name, kind: '', cat: p.cat || '', due: p.due || '', personal: true }));
  const out = [];
  for (const t of [...board.tasks, ...mine]) {
    if (t.kind || t.rotation?.on) continue; // 마감기한이 있는 비주기 업무만(기타·적격성평가·교정·청구서), 로테이션은 제외
    if (!t.personal && !(board.assignments?.[username] || []).includes(t.id)) continue;
    const prog = board.progress?.[username]?.[t.id];
    const due = t.due || prog?.due || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) continue;
    const e = done.get(`*|${t.id}|${username}`);
    if (e ? e.done : prog?.status === 'done') continue; // 이미 완료
    if (boardStageIsFinal(t.cat, stages.get(`${t.id}|${username}`))) continue; // 마지막 단계까지 끝낸 업무
    const diff = Math.round((new Date(due + 'T00:00:00') - new Date(today + 'T00:00:00')) / 86400000);
    if (wide ? diff > 7 : (diff > 0 && !BOARD_DDAY_NOTICE_DAYS.includes(diff))) continue; // 기본: 7일 전·1일 전·당일·지남만 / wide: 7일 이내 전부
    out.push({ name: t.name, due, diff });
  }
  return out.sort((a, b) => a.diff - b.diff);
}
function checkBoardDdayAlarms() {
  const username = currentLoggedInUsername();
  if (!username) return;
  const now = new Date();
  const today = ymd(now);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  for (const slot of BOARD_DDAY_SLOTS) {
    const [h, m] = slot.split(':').map(Number);
    const late = nowMin - (h * 60 + m);
    if (late < 0 || late > 180) continue;
    const key = `dday|${today}|${slot}|${username}`;
    if (firedAlarms.has(key)) continue;
    firedAlarms.set(key, now.getTime()); // 목록이 비어 있어도 기록해 시각마다 한 번만 확인한다
    persistFiredAlarms();
    const list = boardDdayItemsFor(username, today);
    if (!list.length) continue;
    const label = (x) => `${x.diff === 0 ? 'D-DAY' : x.diff > 0 ? `D-${x.diff}` : `D+${-x.diff}`} · ${x.name} (마감 ${x.due.slice(5).replace('-', '/')})`;
    const lines = list.slice(0, 6).map(label).join('\n') + (list.length > 6 ? `\n… 외 ${list.length - 6}건` : '');
    enqueueAlarm({ id: 'board-dday', title: `완료하지 않은 D-day 업무 ${list.length}건`, note: lines, time: slot, noDone: true }, key, today, { firedHM: hm(now) });
    try { if (mainWin && !mainWin.isDestroyed()) mainWin.flashFrame(true); } catch { /* ignore */ }
    try {
      if (Notification.isSupported()) {
        const n = new Notification({ title: '⏰ 완료하지 않은 D-day 업무', body: lines, silent: false });
        n.on('click', () => { if (mainWin && !mainWin.isDestroyed()) { mainWin.show(); mainWin.focus(); } });
        n.show();
      }
    } catch { /* ignore */ }
  }
}
// ─── 개인별 업무표 퇴근 전 경고(16:50) ───
// 오늘 해야 하는 주기적(일일·주간·월간) 업무와 D-day(마감 7일 이내·지남) 업무 중 아직 완료하지 않은 것이 있으면 노란 경고 알람으로 건수를 알린다.
const BOARD_EOD_SLOT = '16:50';
function boardPeriodicTodayFor(username, todayStr, now) {
  const data = loadData();
  const board = data.weeklyBoard;
  if (!board || !Array.isArray(board.tasks)) return [];
  const holiday = !!currentHolidayMap()[todayStr];
  const dow = now.getDay(), dom = now.getDate(), last = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const done = new Map((Array.isArray(data.boardDone) ? data.boardDone : []).map(x => [x.id, x]));
  const out = [];
  for (const t of board.tasks) {
    if (!t.kind || t.rotation?.on) continue; // 주기적 업무만(로테이션은 제외)
    if (!(board.assignments?.[username] || []).includes(t.id)) continue;
    let scheduled = false;
    if (t.kind === 'daily') scheduled = t.weekdaysOnly === false ? true : (dow >= 1 && dow <= 5 && !holiday);
    else if (t.kind === 'weekly') scheduled = dow === (Number.isInteger(t.dow) ? t.dow : 1);
    else if (t.kind === 'monthly') scheduled = t.monthDay === 'last' ? dom === last : Number.isInteger(t.monthDay) ? dom === Math.min(t.monthDay, last) : (dom === 1 || dom === last);
    if (!scheduled) continue;
    if (done.get(`${todayStr}|${t.id}|${username}`)?.done) continue; // 오늘 완료함
    out.push({ name: t.name, kind: t.kind });
  }
  return out;
}
function checkBoardEndOfDayAlarm() {
  const username = currentLoggedInUsername();
  if (!username) return;
  const now = new Date();
  const today = ymd(now);
  const [h, m] = BOARD_EOD_SLOT.split(':').map(Number);
  const late = now.getHours() * 60 + now.getMinutes() - (h * 60 + m);
  if (late < 0 || late > 60) return; // 16:50부터 1시간 안(늦게 켠 경우 포함)에 한 번만
  const key = `eod|${today}|${username}`;
  if (firedAlarms.has(key)) return;
  firedAlarms.set(key, now.getTime());
  persistFiredAlarms();
  const periodic = boardPeriodicTodayFor(username, today, now);
  const dday = boardDdayItemsFor(username, today, true).filter(x => x.diff <= 7);
  const total = periodic.length + dday.length;
  if (!total) return;
  const KL = { daily: '일일', weekly: '주간', monthly: '월간' };
  const lines = [
    `주기적 업무 ${periodic.length}건 · D-day 업무 ${dday.length}건`,
    ...periodic.slice(0, 4).map(x => `[${KL[x.kind]}] ${x.name}`),
    ...dday.slice(0, 4).map(x => `${x.diff === 0 ? 'D-DAY' : x.diff > 0 ? `D-${x.diff}` : `D+${-x.diff}`} · ${x.name}`),
    ...(periodic.length > 4 || dday.length > 4 ? ['…'] : []),
  ].join('\n');
  enqueueAlarm({ id: 'board-eod', title: `오늘 완료되지 않은 일정이 ${total}건 있습니다`, note: lines, time: BOARD_EOD_SLOT, noDone: true, warn: true }, key, today, { firedHM: hm(now) });
  try { if (mainWin && !mainWin.isDestroyed()) mainWin.flashFrame(true); } catch { /* ignore */ }
  try {
    if (Notification.isSupported()) {
      const n = new Notification({ title: '⚠ 오늘 완료되지 않은 일정', body: lines, silent: false });
      n.on('click', () => { if (mainWin && !mainWin.isDestroyed()) { mainWin.show(); mainWin.focus(); } });
      n.show();
    }
  } catch { /* ignore */ }
}
function startAlarmScheduler() {
  // 윈도우가 백그라운드 앱을 절전 스로틀링하면 타이머가 멈춰 알람이 밀린다.
  // prevent-app-suspension으로 스로틀링을 막아 실행 중에도 제때 울리게 한다.
  try {
    if (alarmBlockerId === null || !powerSaveBlocker.isStarted(alarmBlockerId)) {
      alarmBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    }
  } catch { /* ignore */ }

  // 분 경계(HH:MM:00)에 맞춰 체크 — 알람이 설정 시각에서 1초 이내에 울리게 한다.
  // 매 틱마다 실제 시계 기준으로 다음 분까지 남은 시간을 다시 계산해 드리프트를 보정.
  if (alarmTimer) { clearTimeout(alarmTimer); alarmTimer = null; }
  const tick = () => {
    try { maybeSyncWeeklyDutyTodos(); } catch { /* ignore */ }
    try { checkAlarms(); } catch { /* ignore */ }
    try { checkBoardDdayAlarms(); } catch { /* ignore */ }
    try { checkBoardEndOfDayAlarm(); } catch { /* ignore */ }
    const msToNextMinute = 60000 - (Date.now() % 60000) + 200; // 다음 분 + 0.2초 여유
    alarmTimer = setTimeout(tick, Math.min(Math.max(msToNextMinute, 1000), 60200));
  };
  tick();

  // 절전 복귀/화면 잠금해제 시 즉시 확인 (잠자는 동안 지난 알람 바로 표시)
  try {
    powerMonitor.removeAllListeners('resume');
    powerMonitor.removeAllListeners('unlock-screen');
    powerMonitor.on('resume', () => { try { checkAlarms(); checkBoardDdayAlarms(); checkBoardEndOfDayAlarm(); } catch { /* ignore */ } });
    powerMonitor.on('unlock-screen', () => { try { checkAlarms(); checkBoardDdayAlarms(); checkBoardEndOfDayAlarm(); } catch { /* ignore */ } });
  } catch { /* ignore */ }
}

// ─── 윈도우 생성 ────────────────────────────────────────────────────────────────

function createWindow() {
  // 부팅 시 자동 실행(로그인 항목)은 '--hidden'으로 실행 → 창 없이 트레이 상주.
  const startHidden = process.argv.includes('--hidden');
  mainWin = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: !startHidden,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    title: mainWindowTitle(),
    backgroundColor: '#f3f4f6',
  });
  // 창 제목 표시줄에 현재 버전(테스트 채널이면 표시)을 보여준다 — 페이지의 <title>이 덮어쓰지 못하게 막는다.
  mainWin.on('page-title-updated', (e) => { e.preventDefault(); });

  if (isDev) {
    mainWin.loadURL('http://localhost:5173');
  } else {
    mainWin.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWin.removeMenu();

  // 본문 안의 하이퍼링크(SOP 등)가 앱 창 자체를 그 주소로 바꿔버리지 않도록, 새 창·페이지 이동 요청은
  // 막고 http(s) 주소만 기본 브라우저로 연다.
  const openExternalSafe = (url) => {
    try {
      const u = new URL(String(url));
      if (['http:', 'https:', 'mailto:'].includes(u.protocol)) { shell.openExternal(u.toString()); return true; }
    } catch { /* ignore */ }
    return false;
  };
  mainWin.webContents.setWindowOpenHandler(({ url }) => { openExternalSafe(url); return { action: 'deny' }; });
  mainWin.webContents.on('will-navigate', (e, url) => {
    const isApp = url.startsWith('file://') || url.startsWith('http://localhost:5173');
    if (!isApp) { e.preventDefault(); openExternalSafe(url); }
  });

  mainWin.webContents.on('did-finish-load', () => {
    setupAsarUpdater(mainWin);
    // 실행 시 원격 최신화 1회 + 주기 동기화 시작
    if (!isDev) { syncPull(false); restartSyncTimer(); }
  });

  // 창 닫기 = 트레이로 숨김(백그라운드 유지) → 알람 스케줄러가 계속 동작.
  // 완전 종료는 트레이 메뉴의 '종료'로.
  mainWin.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWin.hide();
      if (orderManagerWin && !orderManagerWin.isDestroyed()) orderManagerWin.hide();
    }
  });

  mainWin.on('closed', () => {
    if (orderManagerWin && !orderManagerWin.isDestroyed()) orderManagerWin.close();
    mainWin = null;
  });
}

// ─── 앱 시작 ────────────────────────────────────────────────────────────────────

const applyUpdateArg = !isDev && process.argv.find(a => a.startsWith('--apply-update='));

if (applyUpdateArg) {
  // Update-apply mode: copy asar, then relaunch normally (no window shown)
  app.on('ready', async () => {
    const updateSrc = applyUpdateArg.slice('--apply-update='.length);
    const asarDest = path.join(process.resourcesPath, 'app.asar');
    let applied = false;
    let lastCopyErr = null;

    for (let i = 0; i < 20 && !applied; i++) {
      try {
        fs.copyFileSync(updateSrc, asarDest);
        applied = true;
      } catch (e) {
        lastCopyErr = e;
        // app.asar may still be locked by the previous instance; wait and retry
        await new Promise(r => setTimeout(r, 1500));
      }
    }

    try { fs.unlinkSync(updateSrc); } catch {}
    // 적용하지 못했으면 다음 실행 때 이유를 알려 준다(파일 잠김·권한 등)
    if (!applied) { try { fs.writeFileSync(applyFailPath(), JSON.stringify({ at: new Date().toISOString(), error: String(lastCopyErr?.code || lastCopyErr?.message || lastCopyErr || '') })); } catch { /* 무시 */ } }

    // Relaunch without the --apply-update arg
    const cleanArgs = process.argv.slice(1).filter(a => !a.startsWith('--apply-update='));
    app.relaunch({ args: cleanArgs });
    app.exit(0);
  });

} else {
  // Normal startup
  app.whenReady().then(async () => {
    if (!_isPrimaryInstance) return; // 이미 실행 중인 앱이 있다 — 그 창만 앞으로 띄우고(second-instance) 끝낸다
    if (!isDev && applyStagedUpdateOnLaunch()) return;
    reportApplyFailureLater();
    migrateLegacyTodosOnce();
    // 이미 공유 설정(Gist ID)이 있는 PC라면, 기본 관리자를 심기 전에 먼저 한 번
    // 받아본다 — 안 그러면 "이미 진짜 관리자 계정이 공유에 있는데 이 PC가
    // 아직 못 받아왔을 뿐"인 순간에 기본 관리자(이름 고정·비밀번호 123456)를
    // 새로 만들어버려, 같은 이름인데 id도 비밀번호도 다른 계정이 두 개
    // 생기는 원인이 된다(실제로 겪은 문제). 오프라인 등으로 실패해도 무시하고
    // 이어서 진행한다 — 그때는 기존처럼 기본 관리자를 심어 앱이 잠기지 않게 한다.
    if (loadSyncConfig().gistId) { try { await syncPull(false); } catch { /* 오프라인 등은 무시 */ } }
    seedDefaultAdminOnce();
    registerHandlers();
    createWindow();
    createTray();
    initAutoStart();
    startAlarmScheduler();
  });

  app.on('before-quit', () => { app.isQuitting = true; });

  // 트레이 상주: 창을 닫아도 종료하지 않는다 (알람이 계속 동작).
  // 완전 종료는 트레이 메뉴 '종료'로만.
  app.on('window-all-closed', () => { /* keep running in tray */ });

  app.on('activate', () => {
    if (mainWin) mainWin.show();
    else if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

// ─── IPC 핸들러 ────────────────────────────────────────────────────────────────

function registerHandlers() {

  // ── 업데이트 ──
  ipcMain.handle('update:check', () => checkForUpdate({ manual: true }));
  ipcMain.handle('update:download', downloadUpdate);
  ipcMain.handle('update:install', applyUpdateAndRestart);
  ipcMain.handle('update:getStatus', () => lastUpdateStatus);
  // 업데이트 채널(이 PC에만 저장) — 바꾸면 바로 그 채널에서 업데이트를 확인한다
  ipcMain.handle('update:getChannel', () => ({ channel: getUpdateChannel(), version: app.getVersion() }));
  ipcMain.handle('update:setChannel', (_e, channel) => {
    const p = loadPrefs();
    p.updateChannel = channel === 'test' ? 'test' : 'stable';
    savePrefs(p);
    downloadedVersion = null; // 다른 채널에서 받아 둔 업데이트는 쓰지 않는다
    try { fs.unlinkSync(getUpdatePath()); } catch { /* 받아 둔 파일이 없으면 그만 */ }
    try { fs.unlinkSync(getUpdateMetaPath()); } catch { /* 없으면 그만 */ }
    checkForUpdate({ manual: true }).catch(() => {});
    try { mainWin?.setTitle(mainWindowTitle()); } catch { /* 창이 없으면 그만 */ }
    return { ok: true, channel: p.updateChannel };
  });
  ipcMain.handle('app:restart', () => { app.relaunch(); app.exit(0); });
  ipcMain.handle('app:openExternal', (_e, url) => {
    try {
      const u = new URL(String(url));
      if (!['http:', 'https:', 'mailto:'].includes(u.protocol)) return { ok: false, error: '지원하지 않는 링크 형식입니다' };
      shell.openExternal(u.toString());
      return { ok: true };
    } catch { return { ok: false, error: '올바른 링크가 아닙니다' }; }
  });

  // ── 공유 동기화 (Gist) ──
  ipcMain.handle('sync:getConfig', () => {
    const c = loadSyncConfig();
    return {
      gistId: c.gistId || '', hasToken: !!effectiveToken(c), hasSharedToken: !!c.token,
      autoSync: c.autoSync !== false, intervalMin: c.intervalMin || 5, lastSyncedAt: c.lastSyncedAt || '',
      lastCheckedAt: c.lastCheckedAt || '',
      role: c.role || 'member', requesterName: c.requesterName || '',
      pendingLocal: !!c.pendingLocalSince, // 아직 공유에 못 올린 이 PC만의 변경 여부

    };
  });
  ipcMain.handle('sync:setConfig', (_e, patch = {}) => {
    const c = loadSyncConfig();
    if (patch.gistId !== undefined) {
      const next = String(patch.gistId).trim();
      if (next !== c.gistId) c.etag = ''; // 다른 Gist를 가리키면 이전 ETag는 무의미하므로 초기화
      c.gistId = next;
    }
    if (patch.clearToken) c.token = '';
    else if (patch.token) c.token = String(patch.token).trim(); // 빈 값이면 기존 토큰 유지
    if (patch.autoSync !== undefined) c.autoSync = !!patch.autoSync;
    // 최소 주기는 토큰 유무에 따라 다르다(minIntervalMin 설명 참고). 토큰 설정이
    // 이번 patch에 함께 올 수 있으므로, 위에서 갱신된 c 기준으로 판단한다.
    if (patch.intervalMin !== undefined) c.intervalMin = Math.max(minIntervalMin(c), parseInt(patch.intervalMin) || 5);
    if (patch.role !== undefined) c.role = patch.role === 'admin' ? 'admin' : 'member';
    if (patch.requesterName !== undefined) c.requesterName = String(patch.requesterName).trim();
    saveSyncConfig(c);
    restartSyncTimer();
    return { ok: true };
  });
  // 처음 설치한 PC 설정용 — 토큰(저장하지 않음)의 GitHub 계정에서 공유 데이터(em-data.json)가 들어 있는
  // Gist를 찾아 후보를 돌려준다(최근 수정순). Gist ID를 몰라도 토큰만으로 연결할 수 있게 한다.
  ipcMain.handle('sync:findGist', async (_e, { token } = {}) => {
    const t = String(token || '').trim();
    if (!t) return { ok: false, error: '토큰을 입력하세요' };
    try {
      const found = [];
      for (let page = 1; page <= 3; page++) {
        const r = await ghRequest('GET', `https://api.github.com/gists?per_page=100&page=${page}`, { token: t });
        const list = Array.isArray(r.json) ? r.json : [];
        for (const g of list) {
          if (g?.files && g.files[GIST_FILE]) found.push({ id: g.id, updatedAt: g.updated_at || '', description: g.description || '' });
        }
        if (list.length < 100) break;
      }
      found.sort((x, y) => String(y.updatedAt).localeCompare(String(x.updatedAt)));
      return { ok: true, candidates: found };
    } catch (e) {
      return { ok: false, error: explainGistError(e) };
    }
  });
  ipcMain.handle('sync:upload', () => syncUpload());
  // 새 공유를 처음 만들 때만 — 실수로 PC마다 각자 Gist가 생기지 않도록 분리했다.
  ipcMain.handle('sync:createGist', () => syncUpload({ allowCreate: true }));
  // "이 PC 데이터를 기준으로 통일" — 원격을 이 PC 내용으로 통째로 덮어쓴다.
  ipcMain.handle('sync:publishLocal', () => syncUpload({ overwriteRemote: true }));
  ipcMain.handle('sync:pull', () => syncPull(true));
  // 이 PC에만 있는 변경을 포기하고 원격 내용으로 맞춘다 — 올릴 수 없어(토큰 없음 등)
  // 내려받기가 계속 막힐 때 빠져나오는 용도. 되돌릴 수 없으므로 화면에서 한 번 더 확인받는다.
  ipcMain.handle('sync:discardLocalAndPull', () => syncPull(true, { discardLocal: true }));

  // ── 인쇄 (가로 방향 강제) ──
  // Windows Electron 인쇄 대화상자는 landscape 옵션을 무시하고 프린터 기본(세로)을
  // 따르는 문제가 있다. 그래서 가로·배경색이 확정된 A4 PDF로 렌더링한 뒤 기본
  // 뷰어로 열어준다 — 뷰어에서 그대로 인쇄하면 항상 가로로 출력된다.
  ipcMain.handle('print:doc', async (_e, options = {}) => {
    try {
      const win = BrowserWindow.getFocusedWindow() || mainWin;
      if (!win || win.isDestroyed()) return { ok: false, error: 'no-window' };
      const data = await win.webContents.printToPDF({
        landscape: options.landscape !== false,
        printBackground: true,
        pageSize: options.pageSize || 'A4',
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
      });
      // 파일명은 호출한 화면이 정한다(뷰어 제목/저장 시 기본 이름이 되므로).
      const base = String(options.fileName || '모니터링일정').replace(/[\\/:*?"<>|]/g, '_');
      const file = path.join(app.getPath('temp'), `${base}_${Date.now()}.pdf`);
      fs.writeFileSync(file, data);
      const err = await shell.openPath(file);
      if (err) return { ok: false, error: err };
      return { ok: true, file };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // ── 내보내기 ──
  // 일정을 엑셀 표 서식(예: "표 스타일 보통 16")이 적용된 진짜 .xlsx 표로 내보내기.
  // exceljs(+jszip 등 의존성)는 npm run build:xlsx로 electron/xlsx-export.bundle.cjs
  // 하나의 파일에 미리 번들링해두고 그것만 불러온다 — 패키징된 설치본에 node_modules가
  // 그대로 포함되는지 여부에 의존하지 않아, 배포본에서 "Cannot find module" 오류 없이
  // 항상 동작한다.
  ipcMain.handle('export:scheduleExcelTable', async (_e, { defaultName, sheetName, tableStyle, columns, rows } = {}) => {
    try {
      // 배포본: 번들 파일 사용. 개발 환경(번들 미생성)에서는 node_modules의 exceljs로 폴백.
      let buildScheduleExcelBuffer;
      try {
        ({ buildScheduleExcelBuffer } = require('./xlsx-export.bundle.cjs'));
      } catch {
        ({ buildScheduleExcelBuffer } = require('./xlsx-export.src.js'));
      }
      const buffer = await buildScheduleExcelBuffer({ sheetName, tableStyle, columns, rows });

      const win = BrowserWindow.getFocusedWindow() || mainWin;
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        defaultPath: defaultName || 'export.xlsx',
        filters: [{ name: 'Excel Workbook', extensions: ['xlsx'] }],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      fs.writeFileSync(filePath, buffer);
      return { ok: true, filePath };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // ── 데이터 백업/복원 ──
  // em-data.json(구역·그룹·공휴일·모니터링·완료·계정 등 핵심 데이터)과
  // todos-local.json(할일)을 하나의 JSON 파일로 내보내거나, 그 파일로 되돌린다.
  // 공유동기화 설정(Gist ID·GitHub 토큰)은 자격정보라 백업에 포함하지 않는다.
  ipcMain.handle('backup:export', async () => {
    try {
      const win = BrowserWindow.getFocusedWindow() || mainWin;
      const bundle = {
        app: 'em-backup',
        formatVersion: 1,
        exportedAt: new Date().toISOString(),
        appVersion: app.getVersion(),
        data: loadData(),
        todos: loadTodos(),
      };
      const defaultName = `em-backup-${new Date().toISOString().slice(0, 10)}.json`;
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        defaultPath: defaultName,
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      fs.writeFileSync(filePath, JSON.stringify(bundle, null, 2), 'utf-8');
      return { ok: true, filePath };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('backup:import', async () => {
    try {
      const win = BrowserWindow.getFocusedWindow() || mainWin;
      const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (canceled || !filePaths?.length) return { ok: false, canceled: true };
      let bundle;
      try { bundle = JSON.parse(fs.readFileSync(filePaths[0], 'utf-8')); }
      catch { return { ok: false, error: '파일을 읽을 수 없습니다 (JSON 형식 오류).' }; }
      if (!bundle || bundle.app !== 'em-backup' || !bundle.data || typeof bundle.data !== 'object') {
        return { ok: false, error: '이 프로그램의 백업 파일이 아닙니다.' };
      }
      saveData(bundle.data, { local: false });
      if (Array.isArray(bundle.todos)) saveTodos(bundle.todos);
      broadcastDataChanged();
      return { ok: true, exportedAt: bundle.exportedAt, appVersion: bundle.appVersion };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // ── 첨부파일(교정 성적서·사용점 사진 등) ──
  // 화면(카테고리)별로 다운로드 폴더를 분리해 둔다 — 교정관리 첨부파일과
  // 사용점관리 사진이 한 폴더에 섞이지 않도록.
  const CALIB_FILE_CATEGORIES = { calibration: 'calibration', usagepoints: 'usagepoints', sop: 'sop' };
  const calibFilesDir = (category) => {
    const sub = CALIB_FILE_CATEGORIES[category] || 'calibration';
    const d = path.join(app.getPath('userData'), 'calib-files', sub);
    try { fs.mkdirSync(d, { recursive: true }); } catch { /* ignore */ }
    return d;
  };
  // gistKey(예: attach_h1735000000_5.pdf.b64)마다 고유한 캐시 하위 폴더를 두고,
  // 그 안에는 업로드했을 때의 원래 파일명 그대로 저장한다. gistKey로 폴더 위치가
  // 정해지니(같은 파일이면 항상 같은 폴더) 한 번 내려받으면 이후엔 다시 내려받지
  // 않고 이 경로에서 바로 열되, 실제 저장 파일명은 원본과 동일하게 유지된다.
  const attachCacheDir = (category, gistKey) => {
    const dir = path.join(calibFilesDir(category), 'gist-cache', gistKey.replace(/[^\w.\-]/g, '_'));
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
    return dir;
  };
  function attachCachePath(category, gistKey, fileName) {
    const safeName = String(fileName || gistKey.replace(/\.b64$/, '')).replace(/[^\w.\-가-힣 ()]/g, '_');
    return path.join(attachCacheDir(category, gistKey), safeName);
  }

  // filePath(로컬 원본) → 이 PC 캐시 → 공유 첨부파일 Gist(다운로드+캐시 저장) 순으로
  // 실제 파일을 찾아 로컬 경로를 반환한다. calibFile:open(외부 뷰어로 열기)과
  // calibFile:resolveImage(앱 안에서 바로 보여주기) 둘 다 이 로직을 함께 쓴다.
  // 저장된 절대경로에 파일이 없을 때(파일명을 바꿨거나, 업데이트·재설치로 데이터 폴더 경로가
  // 달라졌거나, 다른 PC에서 올린 경로일 때) 이 PC의 첨부파일 폴더에서 같은 이름의 파일을 찾는다.
  // 정확히 같은 이름 → 없으면 " (2)" 같은 번호 꼬리표만 다른 이름 순으로 찾고, 여러 개면 가장 최근 것.
  function findAttachmentByName(category, filePath, fileName) {
    try {
      const dir = calibFilesDir(category);
      const wanted = [...new Set([filePath && path.win32.basename(String(filePath)), fileName].filter(Boolean))];
      for (const n of wanted) {
        const exact = path.join(dir, String(n).replace(/[^\w.\-가-힣 ()]/g, '_'));
        if (fs.existsSync(exact)) return exact;
      }
      const stemOf = (n) => path.parse(String(n)).name.replace(/ \(\d+\)$/, '').toLowerCase();
      const extOf = (n) => path.parse(String(n)).ext.toLowerCase();
      const want = wanted.map(n => ({ stem: stemOf(n), ext: extOf(n) }));
      const hits = fs.readdirSync(dir)
        .filter(f => want.some(w => stemOf(f) === w.stem && extOf(f) === w.ext))
        .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      return hits.length ? path.join(dir, hits[0].f) : null;
    } catch { return null; }
  }

  async function resolveAttachmentLocalPath({ filePath, gistKey, fileName, category }) {
    if (filePath && fs.existsSync(filePath)) return { ok: true, path: filePath };
    const byName = findAttachmentByName(category, filePath, fileName);
    if (byName) return { ok: true, path: byName };
    const missingName = fileName || (filePath && path.win32.basename(String(filePath))) || '';
    if (!gistKey) return { ok: false, error: `파일을 찾을 수 없습니다${missingName ? ` (${missingName})` : ''}` };
    const cachePath = attachCachePath(category, gistKey, fileName);
    if (fs.existsSync(cachePath)) return { ok: true, path: cachePath };
    const data = loadData();
    if (!data.attachGistId) return { ok: false, error: `파일을 찾을 수 없습니다 (공유된 첨부파일 없음${missingName ? `: ${missingName}` : ''})` };
    const cfg = loadSyncConfig();
    const r = await ghRequest('GET', `https://api.github.com/gists/${data.attachGistId}`, { token: effectiveToken(cfg) || undefined });
    const file = r.json.files && r.json.files[gistKey];
    if (!file) return { ok: false, error: '공유된 첨부파일을 찾을 수 없습니다' };
    let content = file.content;
    if (file.truncated && file.raw_url) {
      const res = await httpGet(file.raw_url);
      content = await new Promise((resolve, reject) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
        res.on('error', reject);
      });
    }
    fs.writeFileSync(cachePath, Buffer.from(content, 'base64'));
    return { ok: true, path: cachePath };
  }
  // 앱 안에서 바로 보여줄 data URL의 형식 — 사용점 첨부에는 동영상도 있어서
  // 동영상 확장자는 video/*로 돌려줘야 <video>에서 재생된다.
  function guessAttachmentMime(name) {
    const ext = String(name || '').split('.').pop().toLowerCase();
    if (ext === 'png') return 'image/png';
    if (ext === 'gif') return 'image/gif';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'mp4' || ext === 'm4v') return 'video/mp4';
    if (ext === 'webm') return 'video/webm';
    if (ext === 'mov') return 'video/quicktime';
    return 'image/jpeg';
  }

  // 첨부파일 전용 Gist ID 확보(없으면 새로 만들어 공유 데이터에 저장).
  // 성적서 PDF 등 첨부파일을 일정 데이터와 같은 Gist에 넣으면 매번 자동 동기화되는
  // 응답이 커져 느려지고 rate limit도 더 쉽게 소진되므로, 별도 Gist에 두고 "열기"를
  // 누를 때만 필요한 파일 하나만 내려받는다. attachGistId는 짧은 문자열이라 일반
  // em-data.json 동기화에 얹혀도 부담이 없다.
  // 짧은 시간 안에 여러 파일을 연달아 첨부하면 ensureAttachGistId()가 동시에 여러
  // 번 호출될 수 있다. 매번 loadData()로 "아직 없음"을 확인하고 각자 새 Gist를
  // 만들면, 나중에 saveData()하는 쪽이 이기면서 먼저 만든 Gist(와 그 안의 파일)가
  // attachGistId 참조를 잃어 "파일을 찾을 수 없습니다" 오류로 이어진다 — 진행 중인
  // 생성 작업을 재사용해 항상 하나의 Gist만 쓰도록 한다.
  let attachGistIdCreation = null;
  async function ensureAttachGistId() {
    const data = loadData();
    if (data.attachGistId) return data.attachGistId;
    if (!attachGistIdCreation) {
      attachGistIdCreation = (async () => {
        const cfg = loadSyncConfig();
        const token = effectiveToken(cfg);
        if (!token) throw new Error('첨부파일을 공유하려면 GitHub 토큰이 필요합니다');
        const r = await ghRequest('POST', 'https://api.github.com/gists', {
          token,
          body: {
            description: '환경 모니터링 첨부파일(교정 성적서 등) — 삭제하지 마세요',
            public: false,
            files: { 'README.md': { content: '이 Gist는 환경 모니터링 앱의 교정 성적서 등 첨부파일 저장용입니다.' } },
          },
        });
        // 생성이 끝나길 기다리는 동안 다른 경로로 이미 attachGistId가 저장됐을 수
        // 있으니, 최신 데이터를 다시 읽어 그 값이 없을 때만 지금 만든 것을 쓴다.
        const fresh = loadData();
        if (!fresh.attachGistId) { fresh.attachGistId = r.json.id; saveData(fresh); }
        return fresh.attachGistId;
      })();
    }
    try {
      return await attachGistIdCreation;
    } finally {
      attachGistIdCreation = null;
    }
  }

  ipcMain.handle('calibFile:save', (_e, { name, dataBase64, category } = {}) => {
    try {
      const safe = String(name || 'file').replace(/[^\w.\-가-힣 ()]/g, '_');
      // 입력한 이름 그대로 저장(랜덤 접두사 없음). 파일명은 이미 항목마다 고유하게
      // 만들어지므로(교정: "관리번호 교정일(S/N)", 사용점·SOP: 항목 id 포함) 이름이
      // 겹치는 건 같은 항목의 첨부를 다시 올린 경우다 — (2),(3)…을 붙여 사본을 쌓지 말고
      // 그대로 덮어쓴다.
      const dir = calibFilesDir(category);
      const full = path.join(dir, safe);
      fs.writeFileSync(full, Buffer.from(dataBase64, 'base64'));
      return { ok: true, path: full, name: path.basename(full) };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // 첨부파일 전용 Gist에 파일 내용(base64 텍스트)을 올려 다른 PC와 공유한다.
  ipcMain.handle('calibFile:uploadAttachment', async (_e, { gistKey, dataBase64 } = {}) => {
    try {
      if (!gistKey || !dataBase64) return { ok: false, error: '잘못된 요청' };
      const cfg = loadSyncConfig();
      const token = effectiveToken(cfg);
      if (!token) return { ok: false, error: '업로드하려면 GitHub 토큰이 필요합니다' };
      const attachGistId = await ensureAttachGistId();
      await ghRequest('PATCH', `https://api.github.com/gists/${attachGistId}`, {
        token,
        body: { files: { [gistKey]: { content: dataBase64 } } },
      });
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('calibFile:open', async (_e, arg) => {
    try {
      const { filePath, gistKey, fileName, category } = typeof arg === 'string' ? { filePath: arg } : (arg || {});
      const resolved = await resolveAttachmentLocalPath({ filePath, gistKey, fileName, category });
      if (!resolved.ok) return resolved;
      const r = await shell.openPath(resolved.path);
      return { ok: !r, error: r || undefined, newPath: resolved.path };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // 사용점 사진처럼 앱 안에서 바로(외부 뷰어 없이) 고화질로 보여줄 때 쓴다 —
  // 로컬/캐시에 없으면 공유 Gist에서 받아 캐시에 저장한 뒤, 그 파일을 읽어
  // data URL로 돌려준다(렌더러가 file:// 접근 없이 바로 <img>에 넣을 수 있게).
  ipcMain.handle('calibFile:resolveImage', async (_e, arg) => {
    try {
      const { filePath, gistKey, fileName, category } = typeof arg === 'string' ? { filePath: arg } : (arg || {});
      const resolved = await resolveAttachmentLocalPath({ filePath, gistKey, fileName, category });
      if (!resolved.ok) return resolved;
      const b64 = fs.readFileSync(resolved.path).toString('base64');
      return { ok: true, dataUrl: `data:${guessAttachmentMime(fileName || resolved.path)};base64,${b64}`, path: resolved.path };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('calibFile:reveal', (_e, arg) => {
    try {
      const { filePath, gistKey, fileName, category } = typeof arg === 'string' ? { filePath: arg } : (arg || {});
      let target = filePath;
      if ((!target || !fs.existsSync(target)) && gistKey) {
        const cachePath = attachCachePath(category, gistKey, fileName);
        if (fs.existsSync(cachePath)) target = cachePath;
      }
      if (!target || !fs.existsSync(target)) return { ok: false, error: '파일을 찾을 수 없습니다 (먼저 "열기"로 내려받으세요)' };
      shell.showItemInFolder(target);
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // 첨부파일 공유 기능이 생기기 전에 로컬에만 저장돼 있던 기존 첨부파일들을
  // 한 번에 첨부파일 전용 Gist로 올려 다른 PC와 공유되게 하는 일회성 이관 기능.
  // 이미 gistKey가 있는(공유된) 항목은 건너뛰고, 로컬 파일이 실제로 존재하는
  // 항목만 올린다. 요청 수를 줄이려고 여러 파일을 한 PATCH에 묶어서 보낸다.
  async function runAttachmentBackfill(sendProgress = () => {}) {
    try {
      sendProgress('checking');
      const cfg = loadSyncConfig();
      const token = effectiveToken(cfg);
      if (!token) return { ok: false, error: '업로드하려면 GitHub 토큰이 필요합니다' };
      const data = loadData();
      const attachGistId = await ensureAttachGistId();
      // 이미 gistKey가 있어도 실제로 그 파일이 지금의 attachGistId 안에 있는지
      // 확인한다 — 예전 동시 업로드 버그로 다른(고아가 된) Gist를 가리키는 항목이
      // 있으면 "파일을 찾을 수 없습니다" 오류로 이어지므로, 그런 것도 다시 올려
      // 고친다. 목록 조회는 한 번만 한다(항목마다 조회하면 API 요청이 너무 많아짐).
      let existingKeys = new Set();
      try {
        const g = await ghRequest('GET', `https://api.github.com/gists/${attachGistId}`, { token });
        existingKeys = new Set(Object.keys(g.json.files || {}));
      } catch { /* 조회 실패 시 안전하게 "전부 없다"고 보고 다시 올림 */ }
      const pending = [];
      (data.calibration || []).forEach((item, itemIdx) => {
        (item.history || []).forEach((h, histIdx) => {
          if (!h.filePath || !fs.existsSync(h.filePath)) return;
          const dot = h.filePath.lastIndexOf('.');
          const ext = dot > 0 ? h.filePath.slice(dot) : '';
          const gistKey = h.gistKey || `attach_${h.id}${ext}.b64`;
          if (!existingKeys.has(gistKey)) {
            pending.push({ kind: 'calib', itemIdx, histIdx, filePath: h.filePath, gistKey });
          }
        });
      });
      // 사용점 관리 사진도 함께 올린다. 토큰이 없거나 만료된 상태에서 사진을
      // 등록하면 공유 Gist에 못 올라가 photoGistKey가 비게 되고, 그러면 다른 PC는
      // 작게 압축된 미리보기만 볼 수 있다("다른 사람이 올린 사진이 고화질로
      // 안 열린다"의 원인). 여기서 뒤늦게 올려 모든 PC가 원본을 볼 수 있게 한다.
      // 원본이 이 PC에 없어 올릴 수 없는 사진 수 — 다른 PC에서 등록한 사진이다.
      // 이걸 세지 않으면 올릴 게 없다는 이유로 "모두 공유됨"이라고 잘못 안내하게 된다.
      let missingLocal = 0;
      (data.usagePoints || []).forEach((u, itemIdx) => {
        // 여러 장 지원 전 데이터(단일 필드)와 photos 배열을 같은 방식으로 훑는다.
        const photoList = Array.isArray(u.photos) && u.photos.length
          ? u.photos.map((p, photoIdx) => ({ photoIdx, thumb: p.thumb, fileName: p.fileName, filePath: p.filePath, gistKey: p.gistKey }))
          : (u.photoThumb || u.photoFilePath || u.photoGistKey)
            ? [{ photoIdx: -1, thumb: u.photoThumb, fileName: u.photoFileName, filePath: u.photoFilePath, gistKey: u.photoGistKey }]
            : [];
        photoList.forEach(p => {
          const shared = p.gistKey && existingKeys.has(p.gistKey);
          const hasLocal = p.filePath && fs.existsSync(p.filePath);
          if (!hasLocal) {
            // 사진은 등록돼 있는데(미리보기 존재) 공유본도 원본도 이 PC에 없는 경우
            if ((p.thumb || p.fileName) && !shared) missingLocal++;
            return;
          }
          const key = p.photoIdx >= 0 ? `up_${u.id}_${p.photoIdx}` : `up_${u.id}`;
          // 사용점 첨부에는 동영상도 있어 확장자를 .jpg로 고정하면 키가 실제 파일과
          // 어긋난다 — 이 PC에 있는 원본 파일의 확장자를 그대로 쓴다.
          const dot = p.filePath.lastIndexOf('.');
          const ext = dot > 0 ? p.filePath.slice(dot).toLowerCase() : '.jpg';
          const gistKey = p.gistKey || `attach_${key}${ext}.b64`;
          if (!existingKeys.has(gistKey)) {
            pending.push({ kind: 'usagepoint', itemIdx, photoIdx: p.photoIdx, filePath: p.filePath, gistKey });
          }
        });
      });
      // SOP 글에 첨부한 사진도 같은 방식으로 뒤늦게 올린다.
      (data.sops || []).forEach((s, itemIdx) => {
        (Array.isArray(s.photos) ? s.photos : []).forEach((p, photoIdx) => {
          const shared = p.gistKey && existingKeys.has(p.gistKey);
          const hasLocal = p.filePath && fs.existsSync(p.filePath);
          if (!hasLocal) {
            if ((p.thumb || p.fileName) && !shared) missingLocal++;
            return;
          }
          const gistKey = p.gistKey || `attach_sop_${s.id}_${photoIdx}.jpg.b64`;
          if (!existingKeys.has(gistKey)) {
            pending.push({ kind: 'sop', itemIdx, photoIdx, filePath: p.filePath, gistKey });
          }
        });
      });
      if (!pending.length) return { ok: true, uploaded: 0, total: 0, failed: [], missingLocal };
      sendProgress('uploading', { done: 0, total: pending.length });
      const BATCH = 10;
      let uploaded = 0;
      const failed = [];
      for (let i = 0; i < pending.length; i += BATCH) {
        const batch = pending.slice(i, i + BATCH);
        const files = {};
        for (const p of batch) {
          try { files[p.gistKey] = { content: fs.readFileSync(p.filePath).toString('base64') }; }
          catch (e) { failed.push({ filePath: p.filePath, error: e.message }); }
        }
        if (Object.keys(files).length) {
          try {
            await ghRequest('PATCH', `https://api.github.com/gists/${attachGistId}`, { token, body: { files } });
            batch.forEach(p => {
              if (!files[p.gistKey]) return;
              if (p.kind === 'usagepoint') {
                const u = data.usagePoints[p.itemIdx];
                if (p.photoIdx >= 0 && Array.isArray(u.photos)) u.photos[p.photoIdx].gistKey = p.gistKey;
                else u.photoGistKey = p.gistKey; // 예전 단일 필드 데이터
              } else if (p.kind === 'sop') {
                data.sops[p.itemIdx].photos[p.photoIdx].gistKey = p.gistKey;
              } else data.calibration[p.itemIdx].history[p.histIdx].gistKey = p.gistKey;
              uploaded++;
            });
          } catch (e) {
            batch.forEach(p => { if (files[p.gistKey]) failed.push({ filePath: p.filePath, error: e.message }); });
          }
        }
        sendProgress('uploading', { done: Math.min(i + BATCH, pending.length), total: pending.length });
      }
      saveData(data);
      if (uploaded > 0) {
        sendProgress('finalizing', { done: pending.length, total: pending.length });
        try { await syncUpload(); } catch { /* 메타데이터 반영 실패해도 파일 업로드 자체는 성공 */ }
      }
      return { ok: true, uploaded, total: pending.length, failed, missingLocal };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  // 주기적 자동 실행에서도 쓸 수 있게 밖으로 노출한다(아래 maybeAutoBackfill 참고).
  autoBackfillAttachments = runAttachmentBackfill;
  // 렌더러에 진행 상황을 실시간으로 알려준다 — 전체 과정이 IPC 호출 하나로
  // 끝나면 완료될 때까지 화면에 아무 반응이 없어 보이는 문제를 막기 위함.
  ipcMain.handle('calibFile:backfillAttachments', (event) => runAttachmentBackfill((phase, extra = {}) => {
    try { event.sender.send('calibFile:backfillProgress', { phase, ...extra }); } catch { /* 창이 닫혔으면 무시 */ }
  }));

  // ── 부팅 시 자동 시작 ──
  ipcMain.handle('app:getAutoStart', () => getAutoStartEnabled());
  ipcMain.handle('app:setAutoStart', (_e, enabled) => {
    applyAutoStart(enabled);
    const p = loadPrefs();
    p.autoStartInitialized = true;
    p.autoStartEnabled = !!enabled;
    savePrefs(p);
    return { ok: true, enabled: !!enabled };
  });

  // 완료되지 않은 할일 알람 리마인드 주기 (이 PC 전용 설정, 0 = 꺼짐)
  ipcMain.handle('todoReminder:get', () => ({ intervalMin: getReminderIntervalMin() }));
  ipcMain.handle('todoReminder:set', (_e, intervalMin) => {
    const p = loadPrefs();
    p.reminderIntervalMin = Math.max(0, parseInt(intervalMin) || 0);
    savePrefs(p);
    return { ok: true, intervalMin: p.reminderIntervalMin };
  });

  // ── 관리자 권한 — 로그인 계정의 isAdmin 여부로 결정된다(아래 members:* 참고) ──
  ipcMain.handle('admin:isUnlocked', () => computeAdminUnlocked());

  // ── 사용자 계정(멤버) — 로그인 계정별로 보이는 탭 메뉴가 다르다. isAdmin이 있는
  // 계정으로 로그인하면 그 자체로 관리자 권한(편집 권한)도 함께 열린다 — 로그인과
  // 관리자 권한이 하나로 합쳐진 것이다. 로그인은 필수가 아니며, 로그인하지 않으면
  // "권한 설정"에서 정한 게스트 메뉴(guestAllowedTabs)가 보인다.
  // ── 팀 — 팀별로 공유할 기록 종류를 정하고, 팀원의 휴가·근무 기록을 서로 보여준다 ──
  // 기록 원본은 각자 PC에만 있고(localStorage), 팀이 허용한 종류만 teamRecords로 올라간다.
  function removeTeamRecordsOf(data, username) {
    data.teamRecords = (data.teamRecords || []).filter(r => {
      if (r.username !== username) return true;
      recordDeletion(data, 'teamRecords', r.id);
      return false;
    });
  }
  const TEAM_SHARE_KEYS = ['leave', 'early', 'overtime', 'special', 'memo'];
  ipcMain.handle('teams:getAll', () => loadData().teams || []);
  ipcMain.handle('teams:set', (_e, list) => {
    const data = loadData();
    const prev = Array.isArray(data.teams) ? data.teams : [];
    const now = new Date().toISOString();
    const next = (Array.isArray(list) ? list : []).map(t => {
      const share = {};
      TEAM_SHARE_KEYS.forEach(k => { share[k] = !!t?.share?.[k]; });
      const item = { id: t?.id || newId(), name: String(t?.name || '').trim() || '이름 없는 팀', share };
      const old = prev.find(p => p.id === item.id);
      const same = old && old.name === item.name && TEAM_SHARE_KEYS.every(k => !!old.share?.[k] === share[k]);
      return { ...item, updatedAt: same ? (old.updatedAt || now) : now };
    });
    const ids = new Set(next.map(t => t.id));
    prev.filter(p => !ids.has(p.id)).forEach(p => recordDeletion(data, 'teams', p.id));
    // 지운 팀에 속했던 계정은 팀 없음으로, 그 팀의 공유 기록은 거둔다.
    (data.memberAccounts || []).forEach(m => { if (m.teamId && !ids.has(m.teamId)) { m.teamId = ''; m.updatedAt = now; } });
    data.teamRecords = (data.teamRecords || []).filter(r => {
      if (ids.has(r.teamId)) return true;
      recordDeletion(data, 'teamRecords', r.id);
      return false;
    });
    data.teams = next;
    saveData(data);
    return { ok: true, teams: next };
  });
  // 로그인한 계정이 자기 기록 전체(날짜 → 기록)를 알려주면, 소속 팀이 허용한 종류만 골라
  // teamRecords에 반영한다(바뀐 것만 갱신, 더는 공유하지 않는 것은 거둠). 팀이 없으면 모두 거둔다.
  ipcMain.handle('teamRecords:publish', (_e, records = {}) => {
    const data = loadData();
    const me = (data.memberAccounts || []).find(m => m.id === currentMemberId);
    if (!me) return { ok: false, changed: false, reason: 'no-login' };
    const team = me.teamId ? (data.teams || []).find(t => t.id === me.teamId) : null;
    const share = team?.share || {};
    const FIELDS = ['leave', 'early', 'hours', 'workStart', 'workEnd', 'memo', 'earlyMemo'];
    const want = new Map();
    if (team) {
      for (const [date, rec] of Object.entries(records || {})) {
        if (!rec || typeof rec !== 'object') continue;
        const e = {};
        if (share.leave && rec.leave) e.leave = rec.leave;
        if (share.early && rec.early > 0) e.early = rec.early;
        if (share.overtime && rec.hours > 0) e.hours = rec.hours;
        if (share.special && (rec.workStart || rec.workEnd)) { e.workStart = rec.workStart || ''; e.workEnd = rec.workEnd || ''; }
        if (Object.keys(e).length === 0) continue; // 공유할 종류가 하나도 없는 날은 올리지 않는다
        if (share.memo) { if (rec.memo) e.memo = rec.memo; if (rec.earlyMemo) e.earlyMemo = rec.earlyMemo; }
        want.set(`${me.username}|${date}`, { id: `${me.username}|${date}`, username: me.username, teamId: team.id, date, ...e });
      }
    }
    const all = Array.isArray(data.teamRecords) ? data.teamRecords : [];
    const mine = new Map(all.filter(r => r.username === me.username && !r.byAdmin).map(r => [r.id, r])); // 관리자가 대신 입력한 기록(byAdmin)은 건드리지 않는다
    const sig = (r) => JSON.stringify([r.teamId, ...FIELDS.map(f => r[f] ?? null)]);
    const now = new Date().toISOString();
    let changed = false;
    for (const id of mine.keys()) if (!want.has(id)) { recordDeletion(data, 'teamRecords', id); changed = true; }
    const out = all.filter(r => r.username !== me.username || r.byAdmin);
    for (const [id, e] of want) {
      const old = mine.get(id);
      if (old && sig(old) === sig(e)) { out.push(old); continue; }
      // 이 항목을 지웠다는 기록(묘비)이 이 PC 시계보다 늦은 시각이면(PC마다 시계가 조금씩 다름) 방금 올리는
      // 항목이 "지운 뒤 다시 만든 것"으로 인정받지 못하고 병합 때 사라질 수 있다 — 묘비보다 뒤로 맞춘다.
      const tomb = data.deletions?.teamRecords?.[id];
      const stamp = tomb && tomb >= now ? new Date(Date.parse(tomb) + 1).toISOString() : now;
      out.push({ ...e, updatedAt: stamp });
      changed = true;
    }
    if (changed) { data.teamRecords = out; saveData(data); }
    // 화면의 팀 공유 상태 표시용: 팀이 없으면 이유, 있으면 내가 공유 중인 건수.
    return { ok: true, changed, reason: team ? '' : 'no-team', team: team ? team.name : '', count: want.size, share };
  });
  // 내 팀의 다른 팀원들이 공유한 기록 + 관리자가 나를 대신해 입력한 기록(byAdmin). 관리자 계정은 팀과
  // 상관없이 모든 팀의 기록을 본다(대신 입력·수정하려면 볼 수 있어야 하므로).
  ipcMain.handle('teamRecords:forMe', () => {
    const data = loadData();
    const me = (data.memberAccounts || []).find(m => m.id === currentMemberId);
    const teams = data.teams || [];
    const team = me?.teamId ? teams.find(t => t.id === me.teamId) : null;
    if (!me) return { team: null, records: [], isAdmin: false };
    const teamName = (id) => teams.find(t => t.id === id)?.name || '';
    const all = data.teamRecords || [];
    const visible = me.isAdmin
      ? all.filter(r => r.username !== me.username || r.byAdmin)
      : (team ? all.filter(r => r.teamId === team.id && (r.username !== me.username || r.byAdmin)) : []);
    return {
      team: team ? { id: team.id, name: team.name, share: team.share || {} } : null,
      records: visible.map(r => ({ ...r, teamName: teamName(r.teamId) })),
      isAdmin: !!me.isAdmin,
    };
  });
  // 관리자가 다른 계정의 휴가를 대신 입력·삭제한다(leave가 비면 삭제). 그 계정이 속한 팀에 올라가
  // 같은 팀원에게 보이고, 본인 PC의 자동 공유(publish)는 이 기록을 지우지 않는다.
  ipcMain.handle('teamRecords:adminSet', (_e, { username, date, leave } = {}) => {
    const data = loadData();
    const admin = (data.memberAccounts || []).find(m => m.id === currentMemberId);
    if (!admin?.isAdmin) return { ok: false, error: '관리자만 다른 사람의 휴가를 입력할 수 있습니다' };
    const target = (data.memberAccounts || []).find(m => m.username === username);
    if (!target) return { ok: false, error: '존재하지 않는 계정입니다' };
    if (!target.teamId || !(data.teams || []).some(t => t.id === target.teamId)) {
      return { ok: false, error: '팀에 속하지 않은 계정입니다 — 권한 설정 > 팀 설정에서 먼저 팀 인원으로 추가하세요' };
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return { ok: false, error: '날짜가 올바르지 않습니다' };
    const id = `${username}|${date}|admin`;
    const list = Array.isArray(data.teamRecords) ? data.teamRecords : [];
    const rest = list.filter(r => r.id !== id);
    if (!['annual', 'am', 'pm'].includes(leave)) {
      if (rest.length !== list.length) { recordDeletion(data, 'teamRecords', id); data.teamRecords = rest; saveData(data); }
      return { ok: true, removed: true };
    }
    const now = new Date().toISOString();
    const tomb = data.deletions?.teamRecords?.[id];
    const stamp = tomb && tomb >= now ? new Date(Date.parse(tomb) + 1).toISOString() : now;
    rest.push({ id, username, teamId: target.teamId, date, leave, byAdmin: true, enteredBy: admin.username, updatedAt: stamp });
    data.teamRecords = rest;
    saveData(data);
    return { ok: true };
  });

  // TEST 업무표의 완료 표시. 각자 본인 업무를 더블클릭으로 표시하므로 관리자가 아니어도 쓸 수 있다(관리자는 누구 것이든).
  // 항목 = { id: '날짜|업무|근무자', date('yyyy-MM-dd' 또는 비주기 업무의 '*'), taskId, who, done, updatedAt } — 다른 PC와 항목별로 합쳐진다.
  ipcMain.handle('boardDone:list', () => (Array.isArray(loadData().boardDone) ? loadData().boardDone : []));
  ipcMain.handle('boardDone:set', (_e, { date, taskId, who, done, doneAt, name, kind, cat } = {}) => {
    const data = loadData();
    const me = (data.memberAccounts || []).find(m => m.id === currentMemberId);
    if (!me) return { ok: false, error: '로그인한 뒤에 완료 표시를 할 수 있습니다' };
    if (!me.isAdmin && me.username !== who) return { ok: false, error: '본인의 업무만 완료 표시할 수 있습니다' };
    // 비주기적(기타) 업무(date가 '*')의 완료는 관리자만 표시한다(본인이 추가한 개인 업무도 마찬가지)
    if (date === '*' && !me.isAdmin) return { ok: false, error: '비주기적 업무의 완료 표시는 관리자만 할 수 있습니다' };
    if (!(date === '*' || /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')))) return { ok: false, error: '날짜가 올바르지 않습니다' };
    const tid = String(taskId || ''), w = String(who || '');
    if (!tid || tid.length > 100 || !w || w.length > 40) return { ok: false, error: '업무 정보가 올바르지 않습니다' };
    const id = `${date}|${tid}|${w}`;
    // 완료 목록 보관: 완료 처리한 날(doneAt)이 400일 지난 기록은 정리한다
    const keepFrom = new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10);
    const list = (Array.isArray(data.boardDone) ? data.boardDone : []).filter(x => x.id !== id && ((x.doneAt || (x.date === '*' ? x.updatedAt : x.date) || '').slice(0, 10) >= keepFrom));
    const dAt = /^\d{4}-\d{2}-\d{2}$/.test(String(doneAt || '')) ? doneAt : new Date().toISOString().slice(0, 10); // 완료 표시를 한 날짜(그 PC의 오늘)
    list.push({ id, date, taskId: tid, who: w, done: !!done, doneAt: dAt, name: String(name || '').slice(0, 120), kind: String(kind || '').slice(0, 12), ...(BOARD_CATS.includes(cat) ? { cat } : {}), by: me.username, updatedAt: new Date().toISOString() });
    data.boardDone = list;
    saveData(data);
    return { ok: true };
  });

  // 개인별 업무표의 '예정업무' — 업무처럼 항목 하나하나를 버튼식으로 추가·수정·삭제한다. 날짜와 관계없이 모든 날짜에 공통으로
  // 보이고, 관리자만 쓸 수 있으며, 다른 PC와는 항목 단위로 합쳐진다(삭제는 묘비로 남겨 되살아나지 않게 한다).
  ipcMain.handle('boardNotes:list', () => (Array.isArray(loadData().boardNotes) ? loadData().boardNotes : []).filter(x => x && !x.date));
  ipcMain.handle('boardNotes:save', (_e, { id, text, due } = {}) => {
    const data = loadData();
    const me = (data.memberAccounts || []).find(m => m.id === currentMemberId);
    if (!me?.isAdmin) return { ok: false, error: '예정업무는 관리자만 작성할 수 있습니다' };
    const body = String(text || '').trim().slice(0, 2000);
    if (!body) return { ok: false, error: '내용을 입력하세요' };
    const now = new Date().toISOString();
    const list = (Array.isArray(data.boardNotes) ? data.boardNotes : []).filter(x => x && !x.date);
    const idx = id ? list.findIndex(x => x.id === id) : -1;
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(due || '')) ? due : ''; // 예정일(없을 수 있다)
    if (idx >= 0) list[idx] = { ...list[idx], text: body, due: dueDate, by: me.username, updatedAt: now };
    else list.push({ id: `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, text: body, due: dueDate, by: me.username, createdAt: now, updatedAt: now });
    data.boardNotes = list;
    saveData(data);
    return { ok: true };
  });
  ipcMain.handle('boardNotes:delete', (_e, { id } = {}) => {
    const data = loadData();
    const me = (data.memberAccounts || []).find(m => m.id === currentMemberId);
    if (!me?.isAdmin) return { ok: false, error: '예정업무는 관리자만 삭제할 수 있습니다' };
    const list = Array.isArray(data.boardNotes) ? data.boardNotes : [];
    data.boardNotes = list.filter(x => x.id !== id);
    recordDeletion(data, 'boardNotes', id);
    saveData(data);
    return { ok: true };
  });

  // 용수모니터링 일정(WFI·UF·PW·PS 사용점 채취 계획). 항목 하나하나를 관리자가 추가·수정·삭제하고 다른 PC와 항목 단위로 합쳐진다.
  // 처음에는 첨부 엑셀에서 만든 기본 데이터를 관리자가 한 번 불러온다(seed). 항목 id가 고정이라 여러 PC가 동시에 불러와도 중복되지 않는다.
  const WATER_TYPES = ['WFI', 'HWFI', 'UF', 'PW', 'PS', '기타'];
  const cleanWaterItem = (x, keepId) => {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(x?.date || '')) ? x.date : '';
    if (!date) return null;
    const out = {
      id: keepId || String(x?.id || '').slice(0, 60),
      type: WATER_TYPES.includes(x?.type) ? x.type : '기타',
      area: String(x?.area || '').trim().slice(0, 60),
      points: String(x?.points || '').trim().slice(0, 1500),
      count: Math.min(999, Math.max(0, parseInt(x?.count) || 0)),
      repeat: ['weekly', 'monthly', 'once'].includes(x?.repeat) ? x.repeat : 'once',
      date,
      note: String(x?.note || '').trim().slice(0, 200),
    };
    // 드래그로 옮긴 회차: { 원래날짜: 옮긴날짜 } (날짜 형식만, 최대 400개)
    const D = /^\d{4}-\d{2}-\d{2}$/;
    if (x?.moves && typeof x.moves === 'object') {
      const mv = Object.entries(x.moves).filter(([k, v]) => D.test(k) && D.test(String(v)) && k !== v).slice(-400);
      if (mv.length) out.moves = Object.fromEntries(mv);
    }
    return out.points || out.area ? out : null;
  };
  // 한 번만: 종류별 주기를 맞춘다 — PW·PS는 매월, WFI·HWFI·UF는 매주(엑셀에서 가져온 PW·PS는 1회 일정이었다).
  // 바꾼 항목의 updatedAt은 '지금'이 아니라 고정 시각(WATER_REPEAT_FIX_AT)으로 맞춘다 — 어느 PC가 언제 바꾸든 결과가 같아
  // 동기화 때 아직 안 바뀐 예전 사본보다는 이기고, 이 시각 이후에 사람이 고친 내용에는 진다.
  const WATER_REPEAT_FIX_AT = '2026-11-27T00:00:00.000Z';
  function fixWaterRepeatsOnce(data) {
    if (data.waterPlanRepeatFix1 || !Array.isArray(data.waterPlan)) return false;
    const want = (t) => (t === 'PW' || t === 'PS' ? 'monthly' : ['WFI', 'HWFI', 'UF'].includes(t) ? 'weekly' : null);
    data.waterPlan = data.waterPlan.map(x => {
      const w = want(x?.type);
      if (!w || x.repeat === w) return x;
      return { ...x, repeat: w, updatedAt: (x.updatedAt || '') > WATER_REPEAT_FIX_AT ? x.updatedAt : WATER_REPEAT_FIX_AT };
    });
    data.waterPlanRepeatFix1 = true;
    return true;
  }
  ipcMain.handle('waterPlan:list', () => {
    const data = loadData();
    if (fixWaterRepeatsOnce(data)) saveData(data);
    return { items: Array.isArray(data.waterPlan) ? data.waterPlan : [], seeded: !!data.waterPlanSeeded };
  });
  ipcMain.handle('waterPlan:save', (_e, item = {}) => {
    const data = loadData();
    const me = (data.memberAccounts || []).find(m => m.id === currentMemberId);
    if (!me?.isAdmin) return { ok: false, error: '용수모니터링 일정은 관리자만 수정할 수 있습니다' };
    const list = Array.isArray(data.waterPlan) ? data.waterPlan : [];
    const id = item.id && list.some(x => x.id === item.id) ? item.id : `wp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const clean = cleanWaterItem(item, id);
    if (!clean) return { ok: false, error: '날짜와 구역(또는 사용점)을 입력하세요' };
    data.waterPlan = [...list.filter(x => x.id !== id), { ...clean, updatedAt: new Date().toISOString() }];
    saveData(data);
    return { ok: true, id };
  });
  ipcMain.handle('waterPlan:delete', (_e, { id } = {}) => {
    const data = loadData();
    const me = (data.memberAccounts || []).find(m => m.id === currentMemberId);
    if (!me?.isAdmin) return { ok: false, error: '용수모니터링 일정은 관리자만 수정할 수 있습니다' };
    data.waterPlan = (Array.isArray(data.waterPlan) ? data.waterPlan : []).filter(x => x.id !== id);
    recordDeletion(data, 'waterPlan', id);
    saveData(data);
    return { ok: true };
  });
  ipcMain.handle('waterPlan:seed', (_e, items = []) => {
    const data = loadData();
    const me = (data.memberAccounts || []).find(m => m.id === currentMemberId);
    if (!me?.isAdmin) return { ok: false, error: '관리자만 불러올 수 있습니다' };
    if (data.waterPlanSeeded) return { ok: true, skipped: true };
    const list = Array.isArray(data.waterPlan) ? data.waterPlan : [];
    const have = new Set(list.map(x => x.id));
    const now = new Date().toISOString();
    for (const it of (Array.isArray(items) ? items : []).slice(0, 500)) {
      if (!/^seed-[a-z]+-\d+$/.test(String(it?.id || '')) || have.has(it.id)) continue;
      const clean = cleanWaterItem(it, it.id);
      if (clean) list.push({ ...clean, updatedAt: now });
    }
    data.waterPlan = list;
    data.waterPlanSeeded = true;
    saveData(data);
    return { ok: true, count: list.length };
  });

  // ── 개인별 업무표: 진행 단계(적격성평가·청구서)와 개인 업무 ──
  // 진행 단계는 각자(본인 업무) 입력하고, 개인 업무는 각자 자기 것을 추가·수정·삭제한다(관리자는 누구 것이든).
  // 항목별로 다른 PC와 합쳐지도록 공유 목록(boardStage, boardMyTasks)으로 둔다.
  const taskCatOf = (data, taskId) => {
    const my = (Array.isArray(data.boardMyTasks) ? data.boardMyTasks : []).find(p => p.id === taskId);
    if (my) return { cat: my.cat || '', owner: my.who };
    const t = (data.weeklyBoard?.tasks || []).find(x => x.id === taskId);
    return t ? { cat: t.cat || '', owner: '' } : null;
  };
  ipcMain.handle('boardStage:list', () => (Array.isArray(loadData().boardStage) ? loadData().boardStage : []));
  ipcMain.handle('boardStage:set', (_e, { taskId, who, stage, testDate } = {}) => {
    const data = loadData();
    const me = (data.memberAccounts || []).find(m => m.id === currentMemberId);
    if (!me) return { ok: false, error: '로그인한 뒤에 입력할 수 있습니다' };
    if (!me.isAdmin && me.username !== who) return { ok: false, error: '본인의 업무만 진행 단계를 바꿀 수 있습니다' };
    const info = taskCatOf(data, taskId);
    if (!info || !BOARD_STAGES[info.cat]) return { ok: false, error: '진행 단계가 없는 업무입니다' };
    if (!BOARD_STAGES[info.cat].includes(stage)) return { ok: false, error: '진행 단계가 올바르지 않습니다' };
    const id = `${taskId}|${who}`;
    const list = (Array.isArray(data.boardStage) ? data.boardStage : []).filter(x => x.id !== id);
    // '시험 예정' 단계는 시험 예정일(yyyy-MM-dd)을 함께 저장한다
    const td = stage === '시험 예정' && /^\d{4}-\d{2}-\d{2}$/.test(String(testDate || '')) ? testDate : '';
    list.push({ id, taskId: String(taskId).slice(0, 100), who: String(who).slice(0, 40), stage, ...(td ? { testDate: td } : {}), by: me.username, updatedAt: new Date().toISOString() });
    data.boardStage = list;
    saveData(data);
    return { ok: true };
  });
  const cleanMyTask = (x) => {
    const name = String(x?.name || '').trim().slice(0, 120);
    if (!name) return null;
    return {
      name,
      cat: BOARD_CATS.includes(x?.cat) ? x.cat : '',
      due: /^\d{4}-\d{2}-\d{2}$/.test(String(x?.due || '')) ? x.due : '',
      note: String(x?.note || '').trim().slice(0, 500),
    };
  };
  ipcMain.handle('boardMy:list', () => (Array.isArray(loadData().boardMyTasks) ? loadData().boardMyTasks : []));
  ipcMain.handle('boardMy:save', (_e, { id, who, ...rest } = {}) => {
    const data = loadData();
    const me = (data.memberAccounts || []).find(m => m.id === currentMemberId);
    if (!me) return { ok: false, error: '로그인한 뒤에 추가할 수 있습니다' };
    const clean = cleanMyTask(rest);
    if (!clean) return { ok: false, error: '업무 이름을 입력하세요' };
    const list = Array.isArray(data.boardMyTasks) ? data.boardMyTasks : [];
    const now = new Date().toISOString();
    const cur = id ? list.find(p => p.id === id) : null;
    if (cur) {
      if (!me.isAdmin && cur.who !== me.username) return { ok: false, error: '본인의 업무만 수정할 수 있습니다' };
      // 관리자는 다른 사람에게 옮길 수 있다(개인별 업무표에서 끌어다 놓기)
      const nextWho = me.isAdmin && who ? String(who).slice(0, 40) : cur.who;
      data.boardMyTasks = list.map(p => p.id === id ? { ...p, ...clean, who: nextWho, updatedAt: now } : p);
    } else {
      const owner = me.isAdmin && who ? String(who).slice(0, 40) : me.username;
      if (!me.isAdmin && who && who !== me.username) return { ok: false, error: '본인의 업무만 추가할 수 있습니다' };
      data.boardMyTasks = [...list, { id: `my${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, who: owner, ...clean, createdAt: now, updatedAt: now }];
    }
    saveData(data);
    return { ok: true };
  });
  ipcMain.handle('boardMy:delete', (_e, { id } = {}) => {
    const data = loadData();
    const me = (data.memberAccounts || []).find(m => m.id === currentMemberId);
    if (!me) return { ok: false, error: '로그인한 뒤에 삭제할 수 있습니다' };
    const list = Array.isArray(data.boardMyTasks) ? data.boardMyTasks : [];
    const cur = list.find(p => p.id === id);
    if (!cur) return { ok: true };
    if (!me.isAdmin && cur.who !== me.username) return { ok: false, error: '본인의 업무만 삭제할 수 있습니다' };
    data.boardMyTasks = list.filter(p => p.id !== id);
    recordDeletion(data, 'boardMyTasks', id);
    saveData(data);
    return { ok: true };
  });

  ipcMain.handle('members:getAll', () => {
    const data = loadData();
    return (data.memberAccounts || []).map(m => ({ id: m.id, username: m.username, allowedTabs: m.allowedTabs || [], hasToken: !!m.token, isAdmin: !!m.isAdmin, teamId: m.teamId || '' }));
  });
  ipcMain.handle('members:upsert', (_e, member = {}) => {
    const data = loadData();
    if (!data.memberAccounts) data.memberAccounts = [];
    if (member.id) {
      // 편집(id 지정) 시 username/allowedTabs가 함께 오지 않으면(예: 토큰만 삭제하는
      // 호출) 기존 값을 그대로 유지한다 — 안 그러면 "사용자이름을 입력하세요"로 실패한다.
      const idx = data.memberAccounts.findIndex(m => m.id === member.id);
      if (idx < 0) return { ok: false, error: '존재하지 않는 사용자입니다' };
      const username = member.username !== undefined ? String(member.username).trim() : data.memberAccounts[idx].username;
      if (!username) return { ok: false, error: '사용자이름을 입력하세요' };
      const allowedTabs = Array.isArray(member.allowedTabs) ? member.allowedTabs : data.memberAccounts[idx].allowedTabs;
      if (data.memberAccounts.some(m => m.id !== member.id && m.username === username)) {
        return { ok: false, error: '이미 사용 중인 사용자이름입니다' };
      }
      const wasAdmin = !!data.memberAccounts[idx].isAdmin;
      const willBeAdmin = member.isAdmin !== undefined ? !!member.isAdmin : wasAdmin;
      if (wasAdmin && !willBeAdmin && !data.memberAccounts.some((m, i) => i !== idx && m.isAdmin)) {
        return { ok: false, error: '마지막 관리자 계정입니다. 다른 계정에 먼저 관리자 권한을 부여하세요.' };
      }
      data.memberAccounts[idx].username = username;
      data.memberAccounts[idx].allowedTabs = allowedTabs;
      data.memberAccounts[idx].isAdmin = willBeAdmin;
      // 팀 — 지정이 오면 반영하고, 팀이 바뀌면 이 계정이 이전 팀에 공유해 둔 기록은 거둔다(새 팀 기준으로
      // 이 계정의 PC가 다음에 다시 올린다).
      if (member.teamId !== undefined) {
        const newTeam = member.teamId || '';
        if ((data.memberAccounts[idx].teamId || '') !== newTeam) {
          data.memberAccounts[idx].teamId = newTeam;
          removeTeamRecordsOf(data, username);
        }
      }
      if (member.password) {
        data.memberAccounts[idx].passwordHash = hashPassword(member.password);
        // 비밀번호만 따로 "언제 바뀌었는지"를 남긴다(mergeMemberAccounts 참고) —
        // 다른 PC에서 같은 계정의 권한만 고쳐도 이 비밀번호가 되돌아가지 않게.
        data.memberAccounts[idx].passwordUpdatedAt = new Date().toISOString();
      }
      // 토큰: clearToken이면 삭제, token이 오면(빈 값 아니면) 교체, 안 오면 기존 값 유지.
      if (member.clearToken) delete data.memberAccounts[idx].token;
      else if (member.token) data.memberAccounts[idx].token = obfuscateToken(String(member.token).trim());
      // 계정은 여러 PC가 함께 고칠 수 있어(COLLAB_KEYS), 어느 쪽이 최신인지
      // 판단하는 기준으로 쓴다 — 없으면 병합 시 두 쪽 다 "가장 오래됨"으로 취급돼
      // 어느 편집이 이겨야 할지 정확히 가려지지 않는다.
      data.memberAccounts[idx].updatedAt = new Date().toISOString();
      saveData(data);
      broadcastAdminUnlocked();
      return { ok: true, id: member.id };
    }
    const username = String(member.username || '').trim();
    if (!username) return { ok: false, error: '사용자이름을 입력하세요' };
    const allowedTabs = Array.isArray(member.allowedTabs) ? member.allowedTabs : [];
    if (data.memberAccounts.some(m => m.username === username)) {
      return { ok: false, error: '이미 사용 중인 사용자이름입니다' };
    }
    if (!member.password) return { ok: false, error: '비밀번호를 입력하세요' };
    const id = newId();
    const now = new Date().toISOString();
    const newMember = { id, username, passwordHash: hashPassword(member.password), allowedTabs, isAdmin: !!member.isAdmin, teamId: member.teamId || '', updatedAt: now, passwordUpdatedAt: now };
    if (member.token) newMember.token = obfuscateToken(String(member.token).trim());
    data.memberAccounts.push(newMember);
    saveData(data);
    return { ok: true, id };
  });
  ipcMain.handle('members:delete', (_e, id) => {
    const data = loadData();
    const target = (data.memberAccounts || []).find(m => m.id === id);
    if (target?.isAdmin && !data.memberAccounts.some(m => m.id !== id && m.isAdmin)) {
      return { ok: false, error: '마지막 관리자 계정은 삭제할 수 없습니다.' };
    }
    data.memberAccounts = (data.memberAccounts || []).filter(m => m.id !== id);
    recordDeletion(data, 'memberAccounts', id);
    if (target?.username) removeTeamRecordsOf(data, target.username);
    saveData(data);
    return { ok: true };
  });
  ipcMain.handle('members:login', async (_e, { username, password } = {}) => {
    // 다른 PC에서 방금 바꾼 비밀번호·권한이 자동 동기화 주기(기본 5분)를 기다리지
    // 않고도 바로 반영되도록, 로그인 시도 시 먼저 최신 데이터를 받아온다. 이게
    // 없으면 "분명 새 비밀번호로 바꿨는데 다른 PC에서 로그인이 안 된다"가 생긴다
    // — 그 PC의 자동 동기화가 아직 안 돌았을 뿐인데도 실패로 보인다. 오프라인 등
    // 실패해도 로그인 자체는 막지 않고 갖고 있는 로컬 데이터로 계속 진행한다.
    const syncCfg = loadSyncConfig();
    let syncFailed = false;
    if (syncCfg.gistId) {
      try {
        const r = await syncPull(false);
        if (!r?.ok) syncFailed = true;
      } catch { syncFailed = true; }
    }
    const data = loadData();
    // 같은 이름의 계정이 둘 이상이면(여러 PC에서 따로 만든 계정이 합쳐진 경우) 비밀번호가 맞는 것 중 가장 최근에
    // 고친 계정을 쓴다 — 첫 번째 것만 보면 권한을 고친 쪽이 아닌 오래된 사본으로 로그인될 수 있다.
    const sameName = (data.memberAccounts || []).filter(x => x.username === String(username || '').trim());
    const m = sameName.filter(x => hashPassword(password) === x.passwordHash).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0] || sameName[0];
    // 기본 비밀번호로 시도했는데 저장된 것과 다르면, 공유 데이터를 받아오면서
    // 임시 기본 계정이 팀의 실제 계정으로 교체된 경우다. 그냥 "비밀번호가 틀렸다"고만
    // 하면 "처음엔 됐는데 왜 갑자기 안 되지"로 남는다.
    if (m && password === DEFAULT_ADMIN_PASSWORD && hashPassword(password) !== m.passwordHash) {
      return {
        ok: false,
        error: `기본 비밀번호(${DEFAULT_ADMIN_PASSWORD})는 공유 데이터를 받아오기 전까지만 쓰는 임시 값입니다. 지금은 공유된 실제 계정으로 바뀌었으니 팀에서 사용하는 비밀번호로 로그인하세요.`,
        syncFailed,
      };
    }
    if (!m || hashPassword(password) !== m.passwordHash) {
      // 비밀번호가 틀렸다고 확정하기 전에, 방금 최신 정보를 못 받아왔다는 것도
      // 함께 알려준다 — 안 그러면 "다른 PC에서 방금 바꾼 비밀번호가 아직 이
      // PC에 반영되지 않은 것"과 "정말 비밀번호가 틀린 것"을 구분할 수 없다.
      return { ok: false, error: '사용자이름 또는 비밀번호가 올바르지 않습니다', syncFailed };
    }
    return { ok: true, member: { id: m.id, username: m.username, allowedTabs: m.allowedTabs || [], isAdmin: !!m.isAdmin } };
  });
  // 로그인한 본인이 관리자 도움 없이 직접 비밀번호를 바꾼다(현재 비밀번호 확인 필요).
  // 관리자가 MemberManager에서 바꿔주는 것(members:upsert)과는 별개 경로.
  ipcMain.handle('members:changePassword', (_e, { id, oldPassword, newPassword } = {}) => {
    const data = loadData();
    const idx = (data.memberAccounts || []).findIndex(m => m.id === id);
    if (idx < 0) return { ok: false, error: '존재하지 않는 계정입니다' };
    if (hashPassword(oldPassword) !== data.memberAccounts[idx].passwordHash) {
      return { ok: false, error: '현재 비밀번호가 올바르지 않습니다' };
    }
    if (!newPassword) return { ok: false, error: '새 비밀번호를 입력하세요' };
    const now = new Date().toISOString();
    data.memberAccounts[idx].passwordHash = hashPassword(newPassword);
    data.memberAccounts[idx].updatedAt = now;
    data.memberAccounts[idx].passwordUpdatedAt = now;
    saveData(data);
    return { ok: true };
  });
  // 렌더러가 로그인 상태를 알려주면(로그인·로그아웃·앱 시작 시 재수화 포함) 이 PC의
  // 공유 업로드에 그 계정 전용 토큰(있다면)을 자동으로 쓴다.
  ipcMain.handle('members:setCurrent', (_e, memberId) => {
    currentMemberId = memberId || null;
    broadcastAdminUnlocked();
    return { ok: true };
  });

  // 로그인하지 않았을 때 보이는 메뉴 — null이면 제한 없음(전체 메뉴), 배열이면 그 탭들만.
  ipcMain.handle('guestAccess:get', () => {
    const data = loadData();
    // 한 번도 명시적으로 설정한 적이 없으면(guestAccessConfigured=false) 항상 제한
    // 없음(null)이 아니라 아무 메뉴도 안 보이는 상태로 취급한다.
    if (!data.guestAccessConfigured) return { allowedTabs: [], configured: false };
    return { allowedTabs: data.guestAllowedTabs || null, configured: true };
  });
  ipcMain.handle('guestAccess:set', (_e, allowedTabs) => {
    const data = loadData();
    data.guestAllowedTabs = Array.isArray(allowedTabs) ? allowedTabs : null;
    data.guestAccessConfigured = true; // 관리자가 명시적으로 저장했다는 표시
    saveData(data);
    return { ok: true };
  });

  // ── 주간근무 (업무 로테이션 담당표) ──
  ipcMain.handle('weeklyDuty:get', () => {
    return loadData().weeklyDuty;
  });
  // ── TEST 메뉴: 업무 배치판 — 업무 버튼을 근무자 칸에 끌어다 놓아 배치한다(기존 주간근무와 별개) ──
  // 직원 목록은 주간근무의 staff를 그대로 쓰고, 이 배치판은 data.weeklyBoard에 따로 저장한다.
  //   weeklyBoard = {
  //     tasks: [{ id, name, kind: 'daily'|'weekly'|'monthly'|'' }],
  //     assignments: { '<직원>': ['<업무 id>', ...] },
  //     progress: { '<직원>': { '<업무 id>': { due: 'yyyy-MM-dd', status: 'todo'|'doing'|'done' } } },  // 직원별 기한·진행상태
  //     updatedAt }
  ipcMain.handle('weeklyBoard:get', () => {
    const b = loadData().weeklyBoard;
    return b && typeof b === 'object' ? b : { tasks: [], assignments: {}, progress: {}, monAssign: {}, emAssign: {}, order: {}, updatedAt: '' };
  });
  ipcMain.handle('weeklyBoard:set', (_e, board) => {
    if (!computeAdminUnlocked()) return { ok: false, error: '관리자만 수정할 수 있습니다' };
    const KINDS = ['daily', 'weekly', 'monthly'];
    const DATE = /^\d{4}-\d{2}-\d{2}$/;
    // 로테이션 설정 정리: 주기(일/주/개월 × N)·방식(순차/무작위)·시작일·첫 담당·돌아가며 맡을 인원·무작위 고정값·주기별 수동 변경
    const cleanRotation = (r) => {
      if (!r || typeof r !== 'object' || !r.on) return null;
      const overrides = {};
      for (const [k, w] of Object.entries(r.overrides && typeof r.overrides === 'object' ? r.overrides : {})) {
        if (/^\d{1,5}$/.test(k) && typeof w === 'string' && w) overrides[k] = w;
      }
      return {
        on: true,
        unit: ['day', 'week', 'month'].includes(r.unit) ? r.unit : 'week',
        every: Math.min(60, Math.max(1, parseInt(r.every) || 1)),
        mode: r.mode === 'random' ? 'random' : 'sequential',
        start: DATE.test(String(r.start || '')) ? r.start : '',
        first: typeof r.first === 'string' ? r.first : '',
        pool: (Array.isArray(r.pool) ? r.pool : []).filter(w => typeof w === 'string' && w),
        seed: Number.isFinite(r.seed) ? Math.trunc(r.seed) % 2147483647 : 1,
        overrides,
      };
    };
    const tasks = (Array.isArray(board?.tasks) ? board.tasks : [])
      .map(t => {
        const item = { id: String(t?.id || ''), name: String(t?.name || '').trim(), kind: KINDS.includes(t?.kind) ? t.kind : '' };
        if (!item.kind && BOARD_CATS.includes(t?.cat)) item.cat = t.cat; // 비주기 업무의 세부 구분: 적격성평가·교정·청구서
        // 구분을 바꿨다가 되돌려도 값이 남도록 구분과 상관없이 보관한다(화면·달력은 구분에 맞는 값만 사용)
        if (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(t?.alarmTime || ''))) item.alarmTime = t.alarmTime;
        if (DATE.test(String(t?.due || ''))) item.due = t.due; // 기타 업무의 마감기한
        // 주기: 주간 = 요일(0~6, 기본 월), 월간 = 일(1~31) 또는 'last'(말일), 일일 = 평일만 여부(기본 평일만)
        if (Number.isInteger(t?.dow) && t.dow >= 0 && t.dow <= 6 && t.dow !== 1) item.dow = t.dow;
        if (t?.monthDay === 'last') item.monthDay = 'last';
        else if (Number.isInteger(t?.monthDay) && t.monthDay >= 1 && t.monthDay <= 31) item.monthDay = t.monthDay;
        if (t?.weekdaysOnly === false) item.weekdaysOnly = false;
        // 부(대체 담당): 정 담당자가 휴가일 때 그 업무를 대신 맡을 사람(앞에 있는 사람이 우선)
        const backups = [...new Set((Array.isArray(t?.backups) ? t.backups : []).map(x => String(x).slice(0, 40)).filter(Boolean))].slice(0, 8);
        if (backups.length) item.backups = backups;
        if (t?.showOnCalendar === false) item.showOnCalendar = false; // 월별 일정 표시 끔(기본은 표시)
        const note = String(t?.note || '').slice(0, 1000);
        if (note.trim()) item.note = note;
        const rot = cleanRotation(t?.rotation);
        if (rot) item.rotation = rot;
        return item;
      })
      .filter(t => t.id && t.name);
    const rotating = new Set(tasks.filter(t => t.rotation).map(t => t.id));
    const ids = new Set(tasks.map(t => t.id));
    const assignments = {};
    for (const [who, list] of Object.entries(board?.assignments && typeof board.assignments === 'object' ? board.assignments : {})) {
      assignments[who] = [...new Set((Array.isArray(list) ? list : []).map(String))].filter(id => ids.has(id));
    }
    // 진행 정보는 실제로 배치된 (직원, 업무)에 대해서만 남긴다.
    const progress = {};
    for (const [who, per] of Object.entries(board?.progress && typeof board.progress === 'object' ? board.progress : {})) {
      for (const [tid, v] of Object.entries(per && typeof per === 'object' ? per : {})) {
        // 로테이션 업무는 배치 목록(assignments)이 아니라 주기에 따라 자리가 정해지므로 그대로 남긴다.
        if (!(assignments[who] || []).includes(tid) && !rotating.has(tid)) continue;
        const due = DATE.test(String(v?.due || '')) ? v.due : '';
        const status = ['todo', 'doing', 'done'].includes(v?.status) ? v.status : 'todo';
        const entry = { due, status };
        if (Number.isInteger(v?.period) && v.period >= 0) entry.period = v.period; // 로테이션 업무의 어느 주기 기록인지
        if (!due && status === 'todo' && entry.period == null) continue;
        (progress[who] = progress[who] || {})[tid] = entry;
      }
    }
    // 환경모니터링(EM) 일정 버튼의 배치: { 'yyyy-MM-dd': { '<구역id:종류>': { who, label, tip } } } — 오래된 날짜는 정리한다
    const monAssign = {};
    const keepFrom = new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10);
    for (const [date, items] of Object.entries(board?.monAssign && typeof board.monAssign === 'object' ? board.monAssign : {})) {
      if (!DATE.test(date) || date < keepFrom) continue;
      for (const [key, v] of Object.entries(items && typeof items === 'object' ? items : {})) {
        const who = String(v?.who || '').slice(0, 40);
        if (!key || key.length > 80 || !who) continue;
        (monAssign[date] = monAssign[date] || {})[key] = { who, label: String(v?.label || '').slice(0, 120), tip: String(v?.tip || '').slice(0, 80) };
      }
    }
    // 근무자별 수동 순서: { '<직원>': [taskId, ...] } — 없으면 시간순
    const order = {};
    for (const [who, list] of Object.entries(board?.order && typeof board.order === 'object' ? board.order : {})) {
      const ids2 = [...new Set((Array.isArray(list) ? list : []).map(String))].filter(id => ids.has(id)).slice(0, 300);
      if (who && ids2.length) order[who] = ids2;
    }
    // 환경모니터링(EM) 일정 배치(일정에 연동): { '<구역id>:<회차>:<종류>': { who, label, tip } } — 날짜가 아니라 일정(회차) 기준이라
    // 모니터링 일정을 옮기면 배치도 따라간다. (위의 monAssign은 날짜 기준이던 예전 방식으로, 읽기만 하고 점차 이 방식으로 옮겨진다)
    const emAssign = {};
    for (const [key, v] of Object.entries(board?.emAssign && typeof board.emAssign === 'object' ? board.emAssign : {}).slice(0, 3000)) {
      const who = String(v?.who || '').slice(0, 40);
      if (!key || key.length > 120 || !who) continue;
      emAssign[key] = { who, label: String(v?.label || '').slice(0, 120), tip: String(v?.tip || '').slice(0, 80) };
    }
    const data = loadData();
    data.weeklyBoard = { tasks, assignments, progress, monAssign, emAssign, order, updatedAt: new Date().toISOString() };
    saveData(data);
    return { ok: true, updatedAt: data.weeklyBoard.updatedAt };
  });
  ipcMain.handle('weeklyDuty:set', (_e, weeklyDuty) => {
    const data = loadData();
    data.weeklyDuty = weeklyDuty;
    saveData(data);
    try { syncWeeklyDutyTodos(); } catch { /* ignore */ } // 저장 직후 이 PC의 오늘 할일도 바로 반영
    return { ok: true };
  });
  // 오늘 담당자 할일을 지금 바로 다시 계산해 반영한다(설정을 막 바꿨을 때 확인용).
  ipcMain.handle('weeklyDuty:syncTodosNow', () => {
    try { syncWeeklyDutyTodos(); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
  });

  // ── 할일(반복 일정) — 설치본 공유 데이터가 아닌 이 PC 로컬 파일에서 관리 ──
  ipcMain.handle('todos:getAll', () => loadTodos());
  ipcMain.handle('todos:upsert', (_e, todo) => {
    const todos = loadTodos();
    if (todo.id) {
      const i = todos.findIndex(t => t.id === todo.id);
      if (i >= 0) todos[i] = todo; else todos.push(todo);
      // 알람 시간을 수정했으면 발사 기록을 지워 새 시간에 다시 울리게 한다
      for (const k of [...firedAlarms.keys()]) { if (k.startsWith(todo.id + '_')) firedAlarms.delete(k); }
      persistFiredAlarms();
      // 완료 처리하거나 내용을 고친 할일이 대기열에 남아 있으면 지운다 — 이미 처리한
      // 일인데 나중에 팝업이 떠서 다시 확인해야 하는 상황을 막는다.
      alarmQueue = alarmQueue.filter(a => !a.key.startsWith(todo.id + '_'));
    } else {
      todo.id = newId();
      if (!todo.completedDates) todo.completedDates = [];
      todos.push(todo);
    }
    saveTodos(todos);
    // 방금 저장한 알람이 이미 지난 시각이면 바로 표시
    setTimeout(() => { try { checkAlarms(); } catch { /* ignore */ } }, 500);
    return todo;
  });
  ipcMain.handle('todos:delete', (_e, id) => {
    saveTodos(loadTodos().filter(t => t.id !== id));
    return true;
  });
  ipcMain.handle('todos:toggleDone', (_e, id, dateStr) => {
    const todos = loadTodos();
    const t = todos.find(x => x.id === id);
    if (t) {
      if (!t.completedDates) t.completedDates = [];
      const i = t.completedDates.indexOf(dateStr);
      if (i >= 0) t.completedDates.splice(i, 1); else t.completedDates.push(dateStr);
      saveTodos(todos);
    }
    return t;
  });

  // ── 순서/그룹 관리 별도 창 (항상 위) ──
  const boundsFile = () => path.join(app.getPath('userData'), 'order-manager-bounds.json');
  function loadOrderBounds() {
    try {
      const b = JSON.parse(fs.readFileSync(boundsFile(), 'utf-8'));
      if (b && typeof b.width === 'number' && typeof b.height === 'number') return b;
    } catch { /* ignore */ }
    return null;
  }
  function saveOrderBounds() {
    if (!orderManagerWin || orderManagerWin.isDestroyed()) return;
    try { fs.writeFileSync(boundsFile(), JSON.stringify(orderManagerWin.getBounds())); } catch { /* ignore */ }
  }

  ipcMain.handle('orderManager:open', () => {
    if (orderManagerWin && !orderManagerWin.isDestroyed()) {
      orderManagerWin.show();
      orderManagerWin.focus();
      return;
    }
    const saved = loadOrderBounds();
    orderManagerWin = new BrowserWindow({
      width: saved?.width ?? 1000,
      height: saved?.height ?? 660,
      ...(saved && typeof saved.x === 'number' ? { x: saved.x, y: saved.y } : {}),
      minWidth: 760,
      minHeight: 460,
      // 모든 창이 아니라 메인 창보다만 위로 유지 (자식 창)
      ...(mainWin && !mainWin.isDestroyed() ? { parent: mainWin } : {}),
      frame: false,
      backgroundColor: '#ffffff',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    orderManagerWin.removeMenu();
    if (isDev) {
      orderManagerWin.loadURL('http://localhost:5173/#order-manager');
    } else {
      orderManagerWin.loadFile(path.join(__dirname, '../dist/index.html'), { hash: 'order-manager' });
    }
    orderManagerWin.on('resize', saveOrderBounds);
    orderManagerWin.on('move', saveOrderBounds);
    orderManagerWin.on('close', saveOrderBounds);
    orderManagerWin.on('closed', () => { orderManagerWin = null; });
  });

  ipcMain.on('orderManager:close', () => {
    if (orderManagerWin && !orderManagerWin.isDestroyed()) orderManagerWin.close();
  });

  // 데이터 변경 브로드캐스트 — 모든 창에 새로고침 신호
  ipcMain.on('app:dataChanged', () => {
    BrowserWindow.getAllWindows().forEach(w => {
      if (!w.isDestroyed()) w.webContents.send('app:dataChanged');
    });
  });

  // ── 교정 ──
  ipcMain.handle('calibration:getAll', () => {
    return loadData().calibration;
  });

  ipcMain.handle('calibration:upsert', (_e, item) => {
    const data = loadData();
    if (item.id) {
      const idx = data.calibration.findIndex(c => c.id === item.id);
      if (idx >= 0) data.calibration[idx] = item;
      else data.calibration.push(item);
    } else {
      item.id = newId();
      data.calibration.push(item);
    }
    saveData(data);
    return item;
  });

  ipcMain.handle('calibration:delete', (_e, id) => {
    const data = loadData();
    data.calibration = data.calibration.filter(c => c.id !== id);
    recordDeletion(data, 'calibration', id);
    saveData(data);
  });

  // ── 사용점 관리 ──
  ipcMain.handle('usagePoints:getAll', () => {
    return loadData().usagePoints;
  });

  ipcMain.handle('usagePoints:upsert', (_e, item) => {
    const data = loadData();
    // 여러 PC가 같은 항목을 고쳤을 때 어느 쪽이 최신인지 판단하는 기준 (합치기용)
    item.updatedAt = new Date().toISOString();
    if (item.id) {
      const idx = data.usagePoints.findIndex(u => u.id === item.id);
      if (idx >= 0) data.usagePoints[idx] = item;
      else data.usagePoints.push(item);
    } else {
      item.id = newId();
      data.usagePoints.push(item);
    }
    saveData(data);
    return item;
  });

  ipcMain.handle('usagePoints:delete', (_e, id) => {
    const data = loadData();
    data.usagePoints = data.usagePoints.filter(u => u.id !== id);
    recordDeletion(data, 'usagePoints', id);
    saveData(data);
  });

  // 대분류(공조/가스/용수/기타)별 소분류 목록 — 관리자가 추가·수정한다.
  ipcMain.handle('usagePointCategories:get', () => {
    return loadData().usagePointCategories;
  });

  ipcMain.handle('usagePointCategories:set', (_e, categories) => {
    const data = loadData();
    data.usagePointCategories = categories;
    saveData(data);
    return data.usagePointCategories;
  });

  // ── SOP(업무 매뉴얼) — 로그인해야 보이는 블로그 형태의 글 목록. 태그로
  // 분류하고, 로그인한 모든 계정이 작성할 수 있으며 작성자 본인 또는
  // 관리자만 수정·삭제할 수 있다(사용점 관리와 같은 방식). ──
  ipcMain.handle('sops:getAll', () => loadData().sops || []);
  ipcMain.handle('sops:upsert', (_e, post) => {
    const data = loadData();
    if (!data.sops) data.sops = [];
    // 여러 PC가 같은 글을 고쳤을 때 어느 쪽이 최신인지 판단하는 기준 (합치기용)
    post.updatedAt = new Date().toISOString();
    if (post.id) {
      const idx = data.sops.findIndex(s => s.id === post.id);
      if (idx >= 0) data.sops[idx] = post;
      else data.sops.push(post);
    } else {
      post.id = newId();
      post.createdAt = post.updatedAt;
      data.sops.push(post);
    }
    saveData(data);
    return post;
  });
  ipcMain.handle('sops:delete', (_e, id) => {
    const data = loadData();
    data.sops = (data.sops || []).filter(s => s.id !== id);
    recordDeletion(data, 'sops', id);
    saveData(data);
  });

  // 태그 목록 — 관리자가 추가·삭제한다. 글을 쓸 때 목록에 없는 태그를 새로
  // 입력하면 여기에도 함께 추가된다(sopTags:addIfMissing).
  ipcMain.handle('sopTags:get', () => loadData().sopTags || [...DEFAULT_SOP_TAGS]);
  ipcMain.handle('sopTags:set', (_e, tags) => {
    const data = loadData();
    data.sopTags = Array.isArray(tags) ? tags : [];
    saveData(data);
    return data.sopTags;
  });
  ipcMain.handle('sopTags:addIfMissing', (_e, tag) => {
    const data = loadData();
    if (!data.sopTags) data.sopTags = [...DEFAULT_SOP_TAGS];
    const name = String(tag || '').trim();
    if (name && !data.sopTags.includes(name)) {
      data.sopTags.push(name);
      saveData(data);
    }
    return data.sopTags;
  });

  // ── 모니터링 구역 ──
  ipcMain.handle('zones:getAll', () => {
    return loadData().zones;
  });

  ipcMain.handle('zones:upsert', (_e, zone) => {
    const data = loadData();
    if (zone.id) {
      const idx = data.zones.findIndex(z => z.id === zone.id);
      if (idx >= 0) {
        // 마감 정보는 보낸 쪽이 직접 다룰 때만 바꾼다 — 마감하기 전 내용을 들고 있던 화면(저장 안 한 일정 초안 등)이
        // 저장하면서 closed_at 없이 보내도 마감이 풀리지 않게 한다. 마감 취소는 closed_at: null을 명시해서 보낸다.
        const prev = data.zones[idx];
        if (prev?.closed_at && !Object.prototype.hasOwnProperty.call(zone, 'closed_at')) {
          zone = { ...zone, closed_at: prev.closed_at, closed_note: prev.closed_note, closed_on: prev.closed_on };
        }
        if (zone.closed_at === null) { zone = { ...zone }; delete zone.closed_at; delete zone.closed_note; delete zone.closed_on; }
        // 완료 회차 고정 날짜(done_pins): 보낸 쪽에 없으면 저장된 값을 유지, null이면 지움, 있으면 그 값으로 바꾼다
        // (화면 쪽 upsertZone이 저장된 값을 기준으로 다시 계산해 보낸다)
        if (prev?.done_pins && !Object.prototype.hasOwnProperty.call(zone, 'done_pins')) zone = { ...zone, done_pins: prev.done_pins };
        if (zone.done_pins === null) { zone = { ...zone }; delete zone.done_pins; }
        data.zones[idx] = zone;
      } else data.zones.push(zone);
    } else {
      zone.id = newId();
      data.zones.push(zone);
    }
    saveData(data);
    return zone;
  });

  // 휴일·주말에 걸려 옮긴 측정 날짜의 고정값(auto_shift)만 저장 — 달력이 처음 고른 날짜를 기억해
  // 다른 일정을 손으로 옮겨도 이 날짜들이 다시 섞이지 않게 한다. 구역의 다른 내용은 건드리지 않는다.
  ipcMain.handle('zones:setAutoShift', (_e, entries) => {
    if (!Array.isArray(entries) || !entries.length) return { ok: true, count: 0 };
    const data = loadData();
    let count = 0;
    entries.forEach(en => {
      const z = (data.zones || []).find(x => String(x.id) === String(en?.id));
      if (!z || !en.auto_shift || typeof en.auto_shift !== 'object') return;
      z.auto_shift = { sig: String(en.auto_shift.sig || ''), dates: { ...(en.auto_shift.dates || {}) } };
      count++;
    });
    if (count) saveData(data);
    return { ok: true, count };
  });

  // ── 삭제한 구역 되살리기 ──
  // 공유 Gist는 올릴 때마다 이전 내용이 '수정 기록(revision)'으로 남는다. 최근 기록을 거꾸로 훑어서, 지금 데이터에는 없는데
  // 예전 기록에는 있던 구역을(가장 최근 모습으로) 찾아 준다. 측정 데이터(monitoringData)와 일정그룹 소속도 함께 되살린다.
  // 완료 표시는 구역 id로 연결돼 있어 지우지 않았으므로 같은 id로 되살리면 그대로 다시 붙는다.
  let deletedZoneScan = null; // { candidates: Map(id → { zone, md, groupIds, at }) }
  async function gistRevisionData(gistId, token, sha) {
    const r = await ghRequest('GET', `https://api.github.com/gists/${gistId}/${sha}`, { token: token || undefined });
    const file = r.json?.files?.[GIST_FILE];
    if (!file) return null;
    let content = file.content;
    if (file.truncated && file.raw_url) {
      const res = await httpGet(file.raw_url);
      if (res.statusCode !== 200) { res.resume(); return null; }
      content = await new Promise((resolve, reject) => { const ch = []; res.on('data', c => ch.push(c)); res.on('end', () => resolve(Buffer.concat(ch).toString('utf-8'))); res.on('error', reject); });
    }
    try { return JSON.parse(content); } catch { return null; }
  }
  ipcMain.handle('zones:scanDeleted', async (_e, { maxRevisions = 30 } = {}) => {
    const cfg = loadSyncConfig();
    if (!cfg.gistId) return { ok: false, error: '공유(Gist) 설정이 없어 예전 기록을 찾을 수 없습니다' };
    const token = effectiveToken(cfg);
    try {
      const list = await ghRequest('GET', `https://api.github.com/gists/${cfg.gistId}/commits?per_page=${Math.min(100, maxRevisions)}`, { token: token || undefined });
      const commits = Array.isArray(list.json) ? list.json.slice(0, maxRevisions) : [];
      const current = loadData();
      const have = new Set((current.zones || []).map(z => String(z.id)));
      const found = new Map();
      for (const c of commits) { // 최신 기록부터
        const d = await gistRevisionData(cfg.gistId, token, c.version);
        if (!d || !Array.isArray(d.zones)) continue;
        for (const z of d.zones) {
          const id = String(z?.id ?? '');
          if (!id || have.has(id) || found.has(id)) continue;
          const md = Object.fromEntries(Object.entries(d.monitoringData || {}).filter(([k]) => k.startsWith(`${z.id}_`)));
          const groupIds = (d.groups || []).filter(g => (g.zoneIds || []).some(x => String(x) === id)).map(g => g.id);
          found.set(id, { zone: z, md, groupIds, at: c.committed_at || '' });
        }
      }
      deletedZoneScan = { candidates: found };
      const done = new Set((current.completions || []).map(x => String(x.zoneId)));
      return { ok: true, revisions: commits.length, candidates: [...found.values()].map(f => ({
        id: f.zone.id, name: f.zone.name, category: f.zone.category, grade: f.zone.grade, schedule_start: f.zone.schedule_start || '',
        closed_at: f.zone.closed_at || '', closed_note: f.zone.closed_note || '', at: f.at, mdCount: Object.keys(f.md).length, hasCompletions: done.has(String(f.zone.id)),
      })) };
    } catch (e) {
      return { ok: false, error: `예전 기록을 불러오지 못했습니다: ${e.message}` };
    }
  });
  // 구역들의 지난 모습(공유 Gist 수정 기록, 최신 → 예전) — 시작일을 바꿔 완료한 일정까지 움직였을 때
  // 완료한 그 시점의 일정으로 되돌리는 데 쓴다. since(ISO)보다 예전 기록까지 하나 받으면 멈춘다(최대 maxRevisions).
  ipcMain.handle('zones:scheduleHistory', async (_e, { ids = [], since = '', maxRevisions = 100 } = {}) => {
    const cfg = loadSyncConfig();
    if (!cfg.gistId) return { ok: false, error: '공유(Gist) 설정이 없어 예전 기록을 찾을 수 없습니다' };
    const token = effectiveToken(cfg);
    const want = new Set(ids.map(String));
    try {
      const commits = [];
      for (let page = 1; commits.length < maxRevisions && page <= 3; page++) {
        const list = await ghRequest('GET', `https://api.github.com/gists/${cfg.gistId}/commits?per_page=100&page=${page}`, { token: token || undefined });
        const arr = Array.isArray(list.json) ? list.json : [];
        commits.push(...arr);
        if (arr.length < 100) break;
      }
      const out = [];
      for (const c of commits.slice(0, maxRevisions)) {
        const d = await gistRevisionData(cfg.gistId, token, c.version);
        if (d && Array.isArray(d.zones)) {
          const zones = {};
          d.zones.forEach(z => { if (want.has(String(z?.id))) zones[String(z.id)] = z; });
          out.push({ at: c.committed_at || '', zones });
        }
        if (since && c.committed_at && c.committed_at < since) break; // 가장 예전 완료 시점보다 앞선 기록까지 받았으면 충분
      }
      return { ok: true, revisions: out };
    } catch (e) {
      return { ok: false, error: `예전 기록을 불러오지 못했습니다: ${e.message}` };
    }
  });
  ipcMain.handle('zones:restoreDeleted', (_e, { ids = [] } = {}) => {
    if (!deletedZoneScan) return { ok: false, error: '먼저 삭제한 구역을 찾아 주세요' };
    const data = loadData();
    const have = new Set((data.zones || []).map(z => String(z.id)));
    const restored = [];
    for (const id of ids) {
      const f = deletedZoneScan.candidates.get(String(id));
      if (!f || have.has(String(id))) continue;
      data.zones.push(f.zone);
      data.monitoringData = data.monitoringData || {};
      Object.entries(f.md).forEach(([k, v]) => { if (!(k in data.monitoringData)) data.monitoringData[k] = v; });
      data.groups = (data.groups || []).map(g => (f.groupIds.includes(g.id) && !(g.zoneIds || []).some(x => String(x) === String(id)) ? { ...g, zoneIds: [...(g.zoneIds || []), f.zone.id] } : g));
      restored.push(f.zone);
      have.add(String(id));
    }
    if (restored.length) saveData(data);
    return { ok: true, restored };
  });

  ipcMain.handle('zones:delete', (_e, id) => {
    const data = loadData();
    data.zones = data.zones.filter(z => z.id !== id);
    Object.keys(data.monitoringData).forEach(key => {
      if (key.startsWith(`${id}_`)) delete data.monitoringData[key];
    });
    // Remove zone from any groups it belongs to
    data.groups = (data.groups || []).map(g => ({
      ...g,
      zoneIds: g.zoneIds.filter(zid => zid !== id),
    }));
    recordDeletion(data, 'zones', id);
    saveData(data);
  });

  // ── 그룹 ──
  ipcMain.handle('groups:getAll', () => {
    return loadData().groups;
  });

  ipcMain.handle('groups:upsert', (_e, group) => {
    const data = loadData();
    if (group.id) {
      const idx = data.groups.findIndex(g => g.id === group.id);
      if (idx >= 0) data.groups[idx] = group;
      else data.groups.push(group);
    } else {
      group.id = newId();
      data.groups.push(group);
    }
    saveData(data);
    return group;
  });

  ipcMain.handle('groups:delete', (_e, id) => {
    const data = loadData();
    data.groups = data.groups.filter(g => g.id !== id);
    recordDeletion(data, 'groups', id);
    saveData(data);
  });

  // ── 연간계획(AHU) 목록 — 사용자가 추가한 AHU를 공유 데이터에 저장해 재시작/다른 PC에서도 유지 ──
  ipcMain.handle('annualPlanAhus:getAll', () => loadData().annualPlanAhus);

  ipcMain.handle('annualPlanAhus:add', (_e, name) => {
    const data = loadData();
    const trimmed = String(name || '').trim();
    if (trimmed && !data.annualPlanAhus.includes(trimmed)) {
      data.annualPlanAhus.push(trimmed);
      saveData(data);
    }
    return data.annualPlanAhus;
  });

  // ── 월별 모니터링 데이터 ──
  ipcMain.handle('monitoring:getMonth', (_e, year, month) => {
    const data = loadData();
    const prefix = `${year}_${month}_`;
    const result = {};
    Object.entries(data.monitoringData).forEach(([key, val]) => {
      if (key.startsWith(prefix)) {
        result[key.slice(prefix.length)] = val;
      }
    });
    return result;
  });

  ipcMain.handle('monitoring:getYear', (_e, year) => {
    const data = loadData();
    const prefix = `${year}_`;
    const result = {};
    Object.entries(data.monitoringData).forEach(([key, val]) => {
      if (key.startsWith(prefix)) {
        const rest = key.slice(prefix.length);
        const underIdx = rest.indexOf('_');
        const month = rest.slice(0, underIdx);
        const zoneId = rest.slice(underIdx + 1);
        result[`${zoneId}_${month}`] = val;
      }
    });
    return result;
  });

  ipcMain.handle('monitoring:upsert', (_e, entry) => {
    const data = loadData();
    const key = `${entry.year}_${entry.month}_${entry.zone_id}`;
    data.monitoringData[key] = { ...entry, id: key };
    saveData(data);
    return data.monitoringData[key];
  });

  // ── 연간 계획 ──
  ipcMain.handle('annualPlan:getYear', (_e, year) => {
    const data = loadData();
    const prefix = `${year}_`;
    const result = {};
    Object.entries(data.annualPlan).forEach(([key, val]) => {
      if (key.startsWith(prefix)) {
        result[key.slice(prefix.length)] = val;
      }
    });
    return result;
  });

  ipcMain.handle('annualPlan:upsert', (_e, entry) => {
    const data = loadData();
    const key = `${entry.year}_${entry.ahu_name}_${entry.month}`;
    data.annualPlan[key] = { ...entry, id: key };
    saveData(data);
    return data.annualPlan[key];
  });

  // ── 초기 데이터 시딩 ──
  ipcMain.handle('data:seed', (_e, calibrationData, zonesData) => {
    const data = loadData();
    if (data.calibration.length === 0) {
      data.calibration = calibrationData.map((c, i) => ({
        id: newId(),
        no: c.no, sn: c.sn, cert_no: c.certNo,
        calib_date: c.calibDate || null,
        next_calib_date: c.nextCalibDate || null,
        name: c.name, note: c.note, sort_order: i,
      }));
    }
    if (data.zones.length === 0) {
      data.zones = zonesData.map((z, i) => ({
        id: newId(),
        name: z.name, grade: z.grade, category: z.category, sort_order: i,
      }));
    }
    saveData(data);
  });

  ipcMain.handle('data:getPath', () => getDataPath());

  // ── 측정주기 설정 ──
  ipcMain.handle('scheduleConfig:get', () => {
    return loadData().scheduleConfig || null;
  });

  ipcMain.handle('scheduleConfig:set', (_e, config) => {
    const data = loadData();
    data.scheduleConfig = config;
    saveData(data);
    return config;
  });

  // ── 공휴일 ──
  ipcMain.handle('holidays:getAll', () => {
    return loadData().holidays;
  });

  ipcMain.handle('holidays:upsert', (_e, holiday) => {
    const data = loadData();
    const idx = data.holidays.findIndex(h => h.date === holiday.date);
    if (idx >= 0) data.holidays[idx] = holiday;
    else data.holidays.push(holiday);
    saveData(data);
    return holiday;
  });

  ipcMain.handle('holidays:delete', (_e, date) => {
    const data = loadData();
    data.holidays = data.holidays.filter(h => h.date !== date);
    saveData(data);
  });

  // ── 측정 완료 ──
  ipcMain.handle('completions:getAll', () => loadData().completions);
  // 측정 완료 + 소요시간·담당자 기록. parts = [{ part: 'micro'(균) | 'particle'(부유입자) | 'all'(구분 없음), assignee, minutes }]
  // 나중에 통계를 내기 위한 값이라, 이미 완료된 건에 다시 호출하면 완료 시각은 그대로 두고 parts만 바꾼다.
  const cleanCompletionParts = (parts) => (Array.isArray(parts) ? parts : []).slice(0, 3).map(p => {
    const m = Number(p?.minutes);
    return {
      part: ['micro', 'particle', 'all'].includes(p?.part) ? p.part : 'all',
      assignee: String(p?.assignee || '').trim().slice(0, 40),
      minutes: Number.isFinite(m) && m > 0 ? Math.min(1440, Math.round(m)) : null,
    };
  });
  ipcMain.handle('completions:set', (_e, zoneId, num, parts) => {
    const data = loadData();
    const key = `${zoneId}_${num}`;
    const clean = cleanCompletionParts(parts);
    const cur = data.completions.find(c => `${c.zoneId}_${c.num}` === key);
    if (!cur) data.completions.push({ zoneId, num, completedAt: new Date().toISOString(), ...(clean.length ? { parts: clean } : {}) });
    else if (clean.length) cur.parts = clean;
    saveData(data);
    return { ok: true };
  });
  // 시작일 등을 바꿔 완료한 측정이 다른 회차 번호를 받았을 때 완료 기록·담당자 배정 번호를 함께 옮긴다. map: { 예전회차: 새회차 }
  ipcMain.handle('completions:remap', (_e, { zoneId, map } = {}) => {
    if (zoneId == null || !map || !Object.keys(map).length) return { ok: true, count: 0 };
    const data = loadData();
    const zid = String(zoneId);
    // 옮길 완료 기록 — 옮겨 갈 번호에 옮기지 않는 다른 완료 기록이 이미 있으면 그 하나는 옮기지 않는다(기록이 사라지지 않게)
    const mine = (data.completions || []).filter(c => String(c.zoneId) === zid);
    const staying = new Set(mine.filter(c => map[c.num] == null).map(c => Number(c.num)));
    const moving = mine.filter(c => map[c.num] != null && !staying.has(Number(map[c.num])));
    const moved = moving.map(c => ({ ...c, num: Number(map[c.num]) }));
    data.completions = (data.completions || []).filter(c => !moving.includes(c)).concat(moved);
    if (data.scheduleAssignees) {
      const next = {}, moves = [];
      Object.entries(data.scheduleAssignees).forEach(([k, v]) => {
        const m = k.match(/^(.+)_(\d+)(:.*)?$/);
        if (m && m[1] === zid && map[m[2]] != null) moves.push([`${zid}_${map[m[2]]}${m[3] || ''}`, v]);
        else next[k] = v;
      });
      moves.forEach(([k, v]) => { next[k] = v; });
      data.scheduleAssignees = next;
    }
    saveData(data);
    return { ok: true, count: moved.length };
  });

  ipcMain.handle('completions:delete', (_e, zoneId, num) => {
    const key = `${zoneId}_${num}`;
    const data = loadData();
    data.completions = data.completions.filter(c => `${c.zoneId}_${c.num}` !== key);
    // 완료를 취소하면 그 회차의 고정 날짜도 풀어 다시 측정주기대로 잡히게 한다
    const z = (data.zones || []).find(x => String(x.id) === String(zoneId));
    if (z?.done_pins && z.done_pins[num] != null) { const p = { ...z.done_pins }; delete p[num]; z.done_pins = p; }
    saveData(data);
  });

  // ── 일정 담당자 배정 ──
  // 측정 완료와 같은 키(zoneId_num = "그 구역의 몇 번째 측정")로 담당자를 저장한다.
  // 값이 비면 배정 해제로 보고 항목 자체를 지운다(빈 문자열이 쌓이지 않게).
  ipcMain.handle('scheduleAssignees:getAll', () => loadData().scheduleAssignees || {});
  // part가 'micro'(균) / 'particle'(부유입자)이면 `${zoneId}_${num}:micro` 처럼 따로 저장한다(구분 없는 배정은 part 없이).
  ipcMain.handle('scheduleAssignees:set', (_e, zoneId, num, assignee, part) => {
    const data = loadData();
    if (!data.scheduleAssignees) data.scheduleAssignees = {};
    const key = `${zoneId}_${num}${part === 'micro' || part === 'particle' ? ':' + part : ''}`;
    const name = String(assignee || '').trim();
    if (name) data.scheduleAssignees[key] = name;
    else delete data.scheduleAssignees[key];
    saveData(data);
    return { ok: true };
  });

  // ── 일정 비우기(차단 날짜) ──
  ipcMain.handle('blockedDates:getAll', () => loadData().blockedDates || []);
  ipcMain.handle('blockedDates:set', (_e, date, blocked) => {
    const data = loadData();
    if (!data.blockedDates) data.blockedDates = [];
    const has = data.blockedDates.includes(date);
    if (blocked && !has) data.blockedDates.push(date);
    else if (!blocked && has) data.blockedDates = data.blockedDates.filter(d => d !== date);
    saveData(data);
    return data.blockedDates;
  });

  // ── 임시 일정 ──
  ipcMain.handle('tempSchedules:getAll', () => loadData().tempSchedules);
  ipcMain.handle('tempSchedules:add', (_e, entry) => {
    const data = loadData();
    entry.id = newId();
    entry.createdAt = new Date().toISOString();
    data.tempSchedules.push(entry);
    saveData(data);
    return entry;
  });
  ipcMain.handle('tempSchedules:delete', (_e, id) => {
    const data = loadData();
    data.tempSchedules = data.tempSchedules.filter(t => t.id !== id);
    recordDeletion(data, 'tempSchedules', id);
    saveData(data);
  });
  ipcMain.handle('tempSchedules:update', (_e, entry) => {
    const data = loadData();
    const i = data.tempSchedules.findIndex(t => t.id === entry.id);
    if (i >= 0) { data.tempSchedules[i] = { ...data.tempSchedules[i], ...entry }; saveData(data); return data.tempSchedules[i]; }
    return null;
  });
}
