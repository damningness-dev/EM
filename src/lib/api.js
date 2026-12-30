import { buildHolidayMap, zoneScheduleKey, remapDoneForReschedule } from './schedule';
const api = window.electronAPI;

// ─── 교정 ─────────────────────────────────────────────────────────────────────

export async function fetchCalibration() {
  return api.invoke('calibration:getAll');
}

export async function upsertCalibration(item) {
  return api.invoke('calibration:upsert', item);
}

export async function deleteCalibration(id) {
  return api.invoke('calibration:delete', id);
}

// 첨부파일(교정 성적서·사용점 사진 등) — 로컬 저장 + (동기화 설정이 있으면)
// 첨부파일 전용 Gist에도 올려 다른 PC와 공유한다. 다른 PC는 "열기"를 누르는
// 순간에만 그 파일 하나를 내려받는다. category로 화면별 다운로드 폴더가 분리된다
// (calibration → 교정관리, usagepoints → 사용점관리).
export async function saveCalibFile(name, dataBase64, category = 'calibration') {
  return api.invoke('calibFile:save', { name, dataBase64, category });
}
export async function uploadCalibAttachment(gistKey, dataBase64) {
  return api.invoke('calibFile:uploadAttachment', { gistKey, dataBase64 });
}
export async function openCalibFile(filePath, gistKey, fileName, category = 'calibration') {
  return api.invoke('calibFile:open', { filePath, gistKey, fileName, category });
}
export async function revealCalibFile(filePath, gistKey, fileName, category = 'calibration') {
  return api.invoke('calibFile:reveal', { filePath, gistKey, fileName, category });
}
// 외부 뷰어를 띄우지 않고, 로컬/캐시/공유 Gist에서 원본 파일을 받아 앱 안에서
// 바로 보여줄 수 있는 data URL로 돌려준다(사용점 사진 미리보기 고화질 표시용).
export async function resolveCalibImage(filePath, gistKey, fileName, category = 'calibration') {
  return api.invoke('calibFile:resolveImage', { filePath, gistKey, fileName, category });
}
// 첨부파일 공유 기능이 생기기 전에 로컬에만 있던 기존 첨부파일들을 한 번에
// 첨부파일 전용 Gist로 올려 다른 PC와 공유되게 하는 일회성 이관 기능.
export async function backfillCalibAttachments() {
  return api.invoke('calibFile:backfillAttachments');
}

// ─── 사용점 관리 ──────────────────────────────────────────────────────────────

export async function fetchUsagePoints() {
  return api.invoke('usagePoints:getAll');
}
export async function upsertUsagePoint(item) {
  return api.invoke('usagePoints:upsert', item);
}
export async function deleteUsagePoint(id) {
  return api.invoke('usagePoints:delete', id);
}
export async function fetchUsagePointCategories() {
  return api.invoke('usagePointCategories:get');
}
export async function saveUsagePointCategories(categories) {
  return api.invoke('usagePointCategories:set', categories);
}

// ─── SOP(업무 매뉴얼) ─────────────────────────────────────────────────────────
export async function fetchSops() {
  return api.invoke('sops:getAll');
}
export async function upsertSop(post) {
  return api.invoke('sops:upsert', post);
}
export async function deleteSop(id) {
  return api.invoke('sops:delete', id);
}
export async function fetchSopTags() {
  return api.invoke('sopTags:get');
}
export async function saveSopTags(tags) {
  return api.invoke('sopTags:set', tags);
}
export async function addSopTagIfMissing(tag) {
  return api.invoke('sopTags:addIfMissing', tag);
}

// ─── 구역 ─────────────────────────────────────────────────────────────────────

export async function fetchZones() {
  return api.invoke('zones:getAll');
}

// 삭제한 구역 되살리기 — 공유 Gist의 예전 기록에서 찾아(scan) 고른 것만 되살린다(restore)
export async function scanDeletedZones(opts = {}) {
  return api.invoke('zones:scanDeleted', opts);
}
export async function restoreDeletedZones(ids) {
  return api.invoke('zones:restoreDeleted', { ids });
}
// 휴일 이동 날짜 고정값만 저장(다른 내용은 건드리지 않음) — entries: [{ id, auto_shift }]
export async function setZonesAutoShift(entries) {
  return api.invoke('zones:setAutoShift', entries);
}
// 구역 저장 전에, 날짜 계산에 쓰이는 값(시작일·시작 회차·등급·요일 규칙·수동 이동 등)이 바뀌면
// 이미 완료한 회차의 날짜를 지금(저장 전) 날짜로 고정한다(done_pins) — 시작일을 바꿔도 완료한 일정은 움직이지 않게.
let pinCtx = null, pinCtxAt = 0;
async function loadPinContext() {
  // 일정 저장하기처럼 여러 구역을 한꺼번에 저장할 때는 같은 기준(저장 전 상태)을 함께 쓴다
  if (pinCtx && Date.now() - pinCtxAt < 1500) return pinCtx;
  pinCtxAt = Date.now();
  pinCtx = Promise.all([
    api.invoke('zones:getAll'), api.invoke('completions:getAll'),
    api.invoke('holidays:getAll').catch(() => []), api.invoke('blockedDates:getAll').catch(() => []),
  ]).then(([zones, comps, hol, blocked]) => {
    const y = new Date().getFullYear();
    const avoid = { ...buildHolidayMap(hol || [], y - 3, y + 6) };
    (blocked || []).forEach(d => { if (!avoid[d]) avoid[d] = '일정비우기'; });
    return { zones: zones || [], done: new Set((comps || []).map(c => `${c.zoneId}_${c.num}`)), avoid };
  });
  return pinCtx;
}
// 저장할 구역 준비 — 반환: { zone, remap: { zoneId, map } | null }
//  _restoreSchedule: 예전 일정으로 되돌리기(고정 해제), _setPins: 고정 날짜를 직접 지정(완료 일정 되돌리기)
//  일정 값이 그대로면 고정 날짜는 저장된 값을 유지(예전에 불러 둔 화면이 덮어쓰지 않게),
//  바뀌었으면 완료한 측정을 날짜 기준으로 새 회차에 다시 맞추고(remapDoneForReschedule) 완료 기록 번호도 옮긴다.
async function prepareZoneSave(zone) {
  if (!zone?.id) return { zone, remap: null };
  if (zone._restoreSchedule) { const { _restoreSchedule, ...rest } = zone; return { zone: rest, remap: null }; } // eslint-disable-line no-unused-vars
  if (zone._setPins) { const { _setPins, ...rest } = zone; return { zone: rest, remap: null }; } // eslint-disable-line no-unused-vars
  const ctx = await loadPinContext();
  const prev = ctx.zones.find(z => String(z.id) === String(zone.id));
  if (!prev?.schedule_start) return { zone, remap: null };
  if (zoneScheduleKey(prev) === zoneScheduleKey(zone)) {
    const z = { ...zone };
    if (prev.done_pins) z.done_pins = prev.done_pins; else delete z.done_pins;
    return { zone: z, remap: null };
  }
  const doneNums = new Set([...ctx.done].filter(k => k.startsWith(`${zone.id}_`)).map(k => Number(k.slice(String(zone.id).length + 1))));
  if (!doneNums.size) return { zone: { ...zone, done_pins: null }, remap: null };
  const { pins, map, zone: adj } = remapDoneForReschedule(prev, zone, doneNums, ctx.avoid);
  const moved = Object.fromEntries(Object.entries(map).filter(([o, n]) => Number(o) !== Number(n)));
  // adj: 완료 기록이 새 첫 측정보다 앞에 있어 시작 회차를 뒤로 미룬 경우가 반영된 구역
  return { zone: { ...zone, start_num: adj.start_num ?? zone.start_num, done_pins: Object.keys(pins).length ? pins : null }, remap: Object.keys(moved).length ? { zoneId: zone.id, map: moved } : null };
}
export async function upsertZone(zone) {
  let z, remap = null;
  try { ({ zone: z, remap } = await prepareZoneSave(zone)); } catch { z = zone; /* 계산에 실패해도 저장은 한다 */ }
  if (z && (z._restoreSchedule || z._setPins)) { z = { ...z }; delete z._restoreSchedule; delete z._setPins; }
  const res = await api.invoke('zones:upsert', z);
  if (remap) { pinCtx = null; await api.invoke('completions:remap', remap).catch(() => {}); }
  return res;
}
// 예전 공유 기록(Gist 수정 기록)에서 구역들의 지난 모습 — 완료 일정 되돌리기용
export async function fetchZoneScheduleHistory(ids, sinceIso) {
  return api.invoke('zones:scheduleHistory', { ids, since: sinceIso });
}

export async function deleteZone(id) {
  return api.invoke('zones:delete', id);
}

// 월별 모니터링에 입력해 둔 측정포인트(부유균/낙하균/표면균/부유입자)를
// 구역의 points_* 필드로 backfill — points가 비어있는 구역만 채우고 영구 저장.
//   airborne=부유균→points_float, settle=낙하균→points_fall,
//   surface=표면균→points_surface, particle=부유입자→points_particle
export async function backfillZonePointsFromMonitoring(zones, years) {
  const num = v => { const n = parseInt(v); return Number.isFinite(n) ? n : 0; };
  const latest = {}; // zoneId → 가장 최근(병합된) 모니터링 엔트리
  for (const y of years) {
    let yearData;
    try { yearData = await fetchAllMonitoringData(y); } catch { continue; }
    Object.entries(yearData || {}).forEach(([key, val]) => {
      const zoneId = key.slice(0, key.lastIndexOf('_'));
      latest[zoneId] = { ...(latest[zoneId] || {}), ...val };
    });
  }
  const updated = [];
  const result = zones.map(z => {
    const hasPoints = z.points_float || z.points_fall || z.points_surface || z.points_particle;
    if (hasPoints) return z;
    const e = latest[z.id];
    if (!e) return z;
    const pf = num(e.airborne), pl = num(e.settle), ps = num(e.surface), pp = num(e.particle);
    if (!pf && !pl && !ps && !pp) return z;
    const nz = { ...z, points_float: pf, points_fall: pl, points_surface: ps, points_particle: pp };
    updated.push(nz);
    return nz;
  });
  for (const u of updated) { try { await upsertZone(u); } catch {} }
  return { zones: result, changed: updated.length };
}

// ─── 월별 모니터링 ────────────────────────────────────────────────────────────

export async function fetchMonitoringData(year, month) {
  return api.invoke('monitoring:getMonth', year, month);
}

export async function fetchAllMonitoringData(year) {
  return api.invoke('monitoring:getYear', year);
}

export async function upsertMonitoringEntry(entry) {
  return api.invoke('monitoring:upsert', entry);
}

// ─── 연간 계획 ────────────────────────────────────────────────────────────────

export async function fetchAnnualPlan(year) {
  return api.invoke('annualPlan:getYear', year);
}

export async function upsertAnnualPlan(entry) {
  return api.invoke('annualPlan:upsert', entry);
}

// 연간계획(AHU) 목록 — 사용자가 화면에서 추가한 AHU도 공유 데이터에 저장되어 유지된다.
export async function fetchAnnualPlanAhus() {
  return api.invoke('annualPlanAhus:getAll');
}
export async function addAnnualPlanAhu(name) {
  return api.invoke('annualPlanAhus:add', name);
}

// ─── 초기 데이터 시딩 ─────────────────────────────────────────────────────────

export async function seedInitialData(calibrationData, zonesData) {
  return api.invoke('data:seed', calibrationData, zonesData);
}

// ─── 측정주기 설정 ────────────────────────────────────────────────────────────

export async function fetchScheduleConfig() {
  return api.invoke('scheduleConfig:get');
}

export async function saveScheduleConfig(config) {
  return api.invoke('scheduleConfig:set', config);
}

// ─── 그룹 ─────────────────────────────────────────────────────────────────────

export async function fetchGroups() {
  return api.invoke('groups:getAll');
}

export async function upsertGroup(group) {
  return api.invoke('groups:upsert', group);
}

export async function deleteGroup(id) {
  return api.invoke('groups:delete', id);
}

// ─── 공휴일 ───────────────────────────────────────────────────────────────────

export async function fetchHolidays() {
  return api.invoke('holidays:getAll');
}

export async function upsertHoliday(holiday) {
  return api.invoke('holidays:upsert', holiday);
}

export async function deleteHoliday(date) {
  return api.invoke('holidays:delete', date);
}

// ─── 측정 완료 ────────────────────────────────────────────────────────────────

// 일정 담당자 — 완료 표시와 같은 키(zoneId_num)로 관리한다. { "zoneId_num": "이름" }
export async function fetchScheduleAssignees() {
  return api.invoke('scheduleAssignees:getAll');
}
// part: 'micro'(균) | 'particle'(부유입자) | 생략(구분 없음)
export async function setScheduleAssignee(zoneId, num, assignee, part) {
  return api.invoke('scheduleAssignees:set', zoneId, num, assignee, part);
}

export async function fetchCompletions() {
  return api.invoke('completions:getAll');
}

// parts: [{ part: 'micro'|'particle'|'all', assignee, minutes }] — 소요시간(분)·담당자 기록(통계용)
export async function setCompletion(zoneId, num, parts) {
  return api.invoke('completions:set', zoneId, num, parts);
}

export async function deleteCompletion(zoneId, num) {
  return api.invoke('completions:delete', zoneId, num);
}

// ─── 일정 비우기(차단 날짜) ────────────────────────────────────────────────────

export async function fetchBlockedDates() {
  return api.invoke('blockedDates:getAll');
}

export async function setBlockedDate(date, blocked) {
  return api.invoke('blockedDates:set', date, blocked);
}

// ─── 할일(반복 일정) ──────────────────────────────────────────────────────────

export async function fetchTodos() {
  return api.invoke('todos:getAll');
}
export async function upsertTodo(todo) {
  return api.invoke('todos:upsert', todo);
}
export async function deleteTodo(id) {
  return api.invoke('todos:delete', id);
}
export async function toggleTodoDone(id, dateStr) {
  return api.invoke('todos:toggleDone', id, dateStr);
}

// ─── 부팅 시 자동 시작 ────────────────────────────────────────────────────────

// 업데이트 채널(이 PC에만 저장): 'stable' 정식 / 'test' 테스트 — { channel, version }
export async function getUpdateChannel() {
  return api.invoke('update:getChannel');
}
export async function setUpdateChannel(channel) {
  return api.invoke('update:setChannel', channel);
}
export async function getAutoStart() {
  return api.invoke('app:getAutoStart');
}
export async function setAutoStart(enabled) {
  return api.invoke('app:setAutoStart', enabled);
}

// ─── 할일 알람 리마인드 주기 (미완료 알람을 몇 분마다 다시 울릴지, 0 = 꺼짐) ──────

export async function getTodoReminderInterval() {
  return api.invoke('todoReminder:get');
}
export async function setTodoReminderInterval(intervalMin) {
  return api.invoke('todoReminder:set', intervalMin);
}

// ─── 관리자 권한 (일정 편집 권한) ──────────────────────────────────────────────
// 로그인 계정의 isAdmin 여부로 결정된다 — 로그인 자체가 곧 관리자 권한이다.

export async function adminIsUnlocked() {
  return api.invoke('admin:isUnlocked');
}

// ─── 사용자 계정(멤버) — 로그인 시 허용된 탭 메뉴만 표시 ───────────────────────────

export async function fetchMembers() {
  return api.invoke('members:getAll');
}
export async function upsertMember(member) {
  return api.invoke('members:upsert', member);
}
export async function deleteMember(id) {
  return api.invoke('members:delete', id);
}
export async function memberLogin(username, password) {
  return api.invoke('members:login', { username, password });
}
// 이 PC에 지금 로그인된 계정을 main 프로세스에 알려, 그 계정에 저장된 토큰이
// 있으면 공유 업로드에 자동으로 쓰이게 한다(로그인·로그아웃·앱 시작 시 호출).
export async function setCurrentMemberOnMain(memberId) {
  return api.invoke('members:setCurrent', memberId || null);
}
// 로그인한 본인이 직접 비밀번호를 바꾼다(관리자 도움 없이, 현재 비밀번호 확인 필요).
export async function memberChangePassword(id, oldPassword, newPassword) {
  return api.invoke('members:changePassword', { id, oldPassword, newPassword });
}
// ─── 팀 — 팀별 공유 항목 설정 + 팀원 휴가·근무 기록 공유 ─────────────────────────────

export async function fetchTeams() {
  return api.invoke('teams:getAll');
}
// list: [{ id?, name, share: { leave, early, overtime, special, memo } }] — 전체 목록을 통째로 저장한다.
export async function saveTeams(list) {
  return api.invoke('teams:set', list);
}
// 이 계정이 기록한 전체(날짜 → 기록)를 알려, 소속 팀이 허용한 종류만 공유 데이터에 반영한다.
export async function publishTeamRecords(records) {
  return api.invoke('teamRecords:publish', records);
}
// 관리자가 다른 계정의 휴가를 대신 입력·삭제한다(leave가 '' 이면 삭제).
export async function adminSetTeamRecord({ username, date, leave }) {
  return api.invoke('teamRecords:adminSet', { username, date, leave });
}
// 내 팀의 다른 팀원들이 공유한 기록 { team, records }.
export async function fetchTeamRecords() {
  return api.invoke('teamRecords:forMe');
}

// 로그인하지 않았을 때 보이는 메뉴 제한 — null이면 제한 없음(전체 메뉴).
export async function fetchGuestAccess() {
  return api.invoke('guestAccess:get');
}
export async function saveGuestAccess(allowedTabs) {
  return api.invoke('guestAccess:set', allowedTabs);
}

// ─── 주간근무 (업무 로테이션 담당표) ───────────────────────────────────────────

export async function fetchWeeklyDuty() {
  return api.invoke('weeklyDuty:get');
}
export async function saveWeeklyDuty(weeklyDuty) {
  return api.invoke('weeklyDuty:set', weeklyDuty);
}
// TEST 메뉴 — 업무 버튼을 근무자에게 끌어다 놓는 배치판
export async function fetchWeeklyBoard() {
  return api.invoke('weeklyBoard:get');
}
export async function saveWeeklyBoard(board) {
  return api.invoke('weeklyBoard:set', board);
}
// TEST 업무표 완료 표시(더블클릭) — 본인 업무만, 관리자는 전체
export async function fetchBoardDone() {
  return api.invoke('boardDone:list');
}
export async function setBoardDone(entry) {
  return api.invoke('boardDone:set', entry);
}
// 개인별 업무표 예정업무(모든 날짜 공통, 항목별 추가·수정·삭제, 관리자만 작성)
export async function fetchBoardNotes() {
  return api.invoke('boardNotes:list');
}
export async function saveBoardNote(entry) {
  return api.invoke('boardNotes:save', entry);
}
export async function deleteBoardNote(id) {
  return api.invoke('boardNotes:delete', { id });
}
// 용수모니터링 일정(WFI·UF·PW·PS) — 관리자가 추가·수정·삭제
export async function fetchWaterPlan() {
  return api.invoke('waterPlan:list');
}
export async function saveWaterPlanItem(item) {
  return api.invoke('waterPlan:save', item);
}
export async function deleteWaterPlanItem(id) {
  return api.invoke('waterPlan:delete', { id });
}
export async function seedWaterPlan(items) {
  return api.invoke('waterPlan:seed', items);
}
// 개인별 업무표: 진행 단계(적격성평가·청구서, 각자 입력)와 개인 업무(각자 추가)
export async function fetchBoardStages() {
  return api.invoke('boardStage:list');
}
export async function setBoardStage(entry) {
  return api.invoke('boardStage:set', entry);
}
export async function fetchMyTasks() {
  return api.invoke('boardMy:list');
}
export async function saveMyTask(entry) {
  return api.invoke('boardMy:save', entry);
}
export async function deleteMyTask(id) {
  return api.invoke('boardMy:delete', { id });
}
export async function syncWeeklyDutyTodosNow() {
  return api.invoke('weeklyDuty:syncTodosNow');
}

// ─── 공유 동기화 (Gist) ───────────────────────────────────────────────────────

export async function syncGetConfig() {
  return api.invoke('sync:getConfig');
}
export async function syncSetConfig(patch) {
  return api.invoke('sync:setConfig', patch);
}
// 토큰으로 이 GitHub 계정의 공유 데이터 Gist 후보를 찾는다(처음 설치 설정용).
export async function syncFindGist(token) {
  return api.invoke('sync:findGist', { token });
}
export async function syncUpload() {
  return api.invoke('sync:upload');
}
// 새 공유(Gist)를 처음 만들 때만 — 평소 업로드로는 새로 만들지 않는다.
export async function syncCreateGist() {
  return api.invoke('sync:createGist');
}
// 이 PC 데이터를 기준으로 공유 데이터를 통째로 덮어쓴다(하나로 통일).
export async function syncPublishLocal() {
  return api.invoke('sync:publishLocal');
}
export async function syncPull() {
  return api.invoke('sync:pull');
}
// 이 PC에만 있는(아직 공유에 못 올린) 변경을 버리고 원격 내용으로 맞춘다.
export async function syncDiscardLocalAndPull() {
  return api.invoke('sync:discardLocalAndPull');
}

// 계정(비밀번호·권한)처럼 다른 PC의 로그인에 곧바로 영향을 주는 변경은 저장 직후
// 바로 공유에 올리고, 올리지 못했으면 그 사실을 호출한 쪽에 알려준다. 평소 저장처럼
// 백그라운드 자동 업로드에만 맡기면 토큰이 없거나 업로드가 실패해도 사용자는
// "변경됨"만 보고 넘어가는데, 실제로는 이 PC에만 남아 있어 "A에서 바꾼 비밀번호로
// B에서 로그인이 안 된다"가 된다. 공유를 아예 안 쓰는 PC면 올릴 곳이 없으니 성공으로 본다.
export async function syncAfterChange() {
  try {
    const cfg = await syncGetConfig();
    if (!cfg?.gistId) return { shared: true };
    if (!cfg?.hasToken) return { shared: false, reason: 'no-token' };
    const r = await syncUpload();
    return r?.ok ? { shared: true } : { shared: false, reason: 'upload-failed', detail: r?.error };
  } catch (e) { return { shared: false, reason: 'upload-failed', detail: e?.message }; }
}

const SYNC_WARNING_TEXT = {
  'no-token': '저장은 됐지만, 이 PC에 등록된 GitHub 토큰이 없어 다른 PC와 아직 공유되지 않았습니다. 동기화 설정에서 토큰을 등록하거나, 토큰이 등록된 PC에서 다시 저장해 주세요.',
  'upload-failed': (detail) => `저장은 됐지만, 공유 업로드에 실패해 다른 PC와 아직 공유되지 않았습니다${detail ? ` (${detail})` : ''}. 잠시 후 자동으로 다시 시도됩니다.`,
};

export function syncWarningText(s) {
  const t = SYNC_WARNING_TEXT[s?.reason];
  return typeof t === 'function' ? t(s.detail) : t;
}

// ─── 임시 일정 ────────────────────────────────────────────────────────────────

export async function fetchTempSchedules() {
  return api.invoke('tempSchedules:getAll');
}

export async function addTempSchedule(entry) {
  return api.invoke('tempSchedules:add', entry);
}

export async function deleteTempSchedule(id) {
  return api.invoke('tempSchedules:delete', id);
}

export async function updateTempSchedule(entry) {
  return api.invoke('tempSchedules:update', entry);
}

// ─── 내보내기 (엑셀/CSV 저장 대화상자) ──────────────────────────────────────────

export async function exportScheduleExcelTable({ defaultName, sheetName, tableStyle, columns, rows }) {
  return api.invoke('export:scheduleExcelTable', { defaultName, sheetName, tableStyle, columns, rows });
}

// ─── 데이터 백업/복원 (구역·그룹·모니터링·완료·계정·할일 등을 JSON 파일로) ──────────

export async function backupExport() {
  return api.invoke('backup:export');
}

export async function backupImport() {
  return api.invoke('backup:import');
}

export async function restartApp() {
  return api.invoke('app:restart');
}

// ─── 인쇄 (Electron 가로 방향·배경색 강제) ──────────────────────────────────────

export async function printDoc(options = {}) {
  return api.invoke('print:doc', options);
}
