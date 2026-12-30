import { useState, useEffect, useMemo, useCallback, useRef, useImperativeHandle, forwardRef, Fragment } from 'react';
import { fetchCalibration, fetchZones, fetchAnnualPlan, upsertZone, fetchGroups, upsertGroup, deleteGroup, fetchHolidays, fetchCompletions, setCompletion, deleteCompletion, fetchScheduleAssignees, setScheduleAssignee, fetchMembers, fetchTempSchedules, addTempSchedule, deleteTempSchedule, updateTempSchedule, fetchScheduleConfig, saveScheduleConfig, backfillZonePointsFromMonitoring, fetchBlockedDates, setBlockedDate, fetchTodos, upsertTodo, deleteTodo, syncGetConfig, syncUpload, exportScheduleExcelTable, printDoc } from '../lib/api';
import { fetchWeeklyBoard, fetchWeeklyDuty, setZonesAutoShift } from '../lib/api';
import { boardTasksOn, workerDot } from '../lib/boardRotation';
import { mergeScheduleConfig, buildZoneOrderRank, buildScheduleByDate, buildMonitorRows, isWaterZone, collectNewAutoShift, applyAutoShift } from '../lib/monitoringDay';
import { publishTeamRecords, fetchTeamRecords, adminSetTeamRecord, fetchTeams, setCurrentMemberOnMain, syncAfterChange } from '../lib/api';
import { parseISO, differenceInDays, format } from 'date-fns';
import { calcEndDate, totalCount, zoneSpec, getDragBounds, remapDoneForReschedule, NEXT_GRADE, GRADE_PRIORITY, NTH_LABEL, DOW_LABEL, buildHolidayMap, computeCascadeSchedules, optimizeMonthSchedule, setScheduleConfig, DEFAULT_SCHEDULE_SPECS, MAJOR_CATS, getMajorCat, isCombinedCat } from '../lib/schedule';
import { GRADE_COLORS, CATEGORY_SECTION } from '../data/initialData';
import { effectiveCalib } from '../utils/calibUtils';
import OrderGroupManager from './OrderGroupManager';
import CalendarSettingsDialog from './CalendarSettingsDialog';

const DOW_LABELS = ['일', '월', '화', '수', '목', '금', '토'];
const MONTH_KR = ['1월','2월','3월','4월','5월','6월','7월','8월','9월','10월','11월','12월'];

const TYPE_COLORS = {
  daily:    'bg-red-100 text-red-700 border border-red-200',
  weekly:   'bg-blue-100 text-blue-700 border border-blue-200',
  biweekly: 'bg-emerald-100 text-emerald-700 border border-emerald-200',
  monthly:  'bg-violet-100 text-violet-700 border border-violet-200',
};

const CAT_CHIP_BG = {
  '공조':   'bg-white border border-gray-300',
  '질소가스': 'bg-purple-100 border border-purple-200',
  '압축공기': 'bg-yellow-100 border border-yellow-200',
};
const GRADE_CHIP_TEXT = {
  'P1': 'text-red-700',
  'P2': 'text-green-700',
  'P3': 'text-blue-700',
  '유지관리': 'text-indigo-900',
};

const TYPE_LABEL = { daily: '일1회', weekly: '주1회', biweekly: '격주', monthly: '월1회' };

// 측정주기 설정 — 유형 옵션 / 기본 간격
const CYCLE_TYPES = [
  { value: 'daily',     label: '매일(일1회)' },
  { value: 'weekly',    label: '주1회' },
  { value: 'biweekly',  label: '격주(2주)' },
  { value: 'monthly',   label: '월1회' },
  { value: 'quarterly', label: '분기1회(3개월)' },
];
const DEFAULT_INTERVAL = { daily: 1, weekly: 7, biweekly: 14, monthly: null, quarterly: null };
const CYCLE_GRADES = ['P1', 'P2', 'P3', '유지관리'];
const CYCLE_CATS = ['공조', '압축공기', '질소가스', '용수'];

const DEFAULT_CHIP_COLORS = {
  'cat_공조':       { bg: '#ffffff', border: '#d1d5db' },
  'cat_질소가스':   { bg: '#f3e8ff', border: '#e9d5ff' },
  'cat_압축공기':   { bg: '#fef9c3', border: '#fde68a' },
  'cat_용수':       { bg: '#ccfbf1', border: '#99f6e4' },
  'grade_P1':       { text: '#b91c1c' },
  'grade_P2':       { text: '#15803d' },
  'grade_P3':       { text: '#1d4ed8' },
  'grade_유지관리': { text: '#312e81' },
  'calib':          { bg: '#fef3c7', border: '#fde68a', text: '#92400e' },
};

function buildGrid(year, month, weekStart = 'sun') {
  // leading blanks = days from the week-start weekday up to the 1st.
  const firstDow = new Date(year, month - 1, 1).getDay();
  const lead = weekStart === 'sun' ? firstDow : (firstDow + 6) % 7;
  const daysInMonth = new Date(year, month, 0).getDate();
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const prevMonthDays = new Date(prevYear, prevMonth, 0).getDate();
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;

  const cells = [];
  for (let i = lead - 1; i >= 0; i--) {
    cells.push({ day: prevMonthDays - i, year: prevYear, month: prevMonth, isOther: true });
  }
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({ day: d, year, month, isOther: false });
  }
  let nextDay = 1;
  while (cells.length % 7 !== 0) {
    cells.push({ day: nextDay++, year: nextYear, month: nextMonth, isOther: true });
  }
  return cells;
}

// 수동 인쇄 배율(%) → 달력 셀 글씨 크기(px). 자동 맞춤의 기본값(8px)을 기준으로
// 비율만큼 늘리거나 줄인다 — .print-area 자체 크기(760px 고정)는 건드리지 않고
// 그 안의 일정 박스·글씨만 커지거나 작아지게 한다.
function manualScaleFontPx(percent) {
  return Math.max(3, Math.min(16, 8 * (percent || 100) / 100));
}

// 인쇄 표시 옵션 — 등급 버튼(P1·P2·P3·유지)과 일정 뒤 회차([1/12])를 끄고 켠다. 자동 맞춤·수동
// 배율 모두에 적용된다(숨기면 칸 안 공간이 늘어 자동 맞춤의 글씨도 더 크게 잡힌다).
function printToggleCss(prefix, { showGrade, showRound, showOt, showLegend, showDone }) {
  return `
    ${showGrade ? '' : `${prefix} .cal-grade-btn { display: none !important; }`}
    ${showRound ? '' : `${prefix} .cal-round { display: none !important; }`}
    ${showOt ? '' : `${prefix} .cal-ot-btn { display: none !important; }`}
    ${showLegend ? '' : `${prefix} .cal-legend { display: none !important; }`}
    ${showDone ? '' : `
      ${prefix} .cal-done { opacity: 1 !important; text-decoration: none !important; }
      ${prefix} .cal-done-row { background-color: transparent !important; }
      ${prefix} .cal-done-badge { visibility: hidden !important; }`}
  `;
}

// 복제한 달력에서 주(행)별 일정 칩 개수의 최댓값을 센다(높이 배율에서 행 높이를 나눌 때 사용).
function weekChipCounts(root) {
  const cells = Array.from(root.querySelectorAll('.cal-day'));
  const out = [];
  for (let i = 0; i < cells.length; i += 7) {
    out.push(Math.max(0, ...cells.slice(i, i + 7).map(c => c.querySelectorAll('.cal-events > *').length)));
  }
  return out;
}

// 수동 인쇄 배율(달력) — 네 가지를 따로 조절한다.
//  · font   글씨 배율: 칸 안 모든 글씨 크기
//  · button 버튼 배율: 일정 박스·단계 버튼·포인트 칩·연장/휴가 배지·날짜 원의 크기(여백·글씨)
//  · cell   가로 비율: 달력 전체 크기는 A4 기준으로 고정한 채, 주말(토·일) 칸의 폭을 평일
//           칸 대비 몇 %로 할지 정한다(100% = 같은 폭, 작게 하면 평일 칸이 그만큼 넓어짐).
// prefix는 실제 인쇄(.print-portal)와 설정창 미리보기(.print-portal.print-preview-box)가 같이 쓴다.
//  · height 높이 배율: 달력 전체 높이는 A4에 고정한 채, 일정이 많은 주(행)를 더 높게·적은 주를
//           더 낮게 나눈다. 0% = 모든 주 같은 높이(기본), 100% = 주별 일정 수에 비례.
// rows는 주별 일정 개수(weekChipCounts) — 미리보기·인쇄 모두 복제한 달력에서 센다.
function manualCalendarCss(prefix, { font, button, cell, height, rows, weekStart }) {
  const f = manualScaleFontPx(font);
  const b = Math.max(0.3, (button || 100) / 100);
  const w = Math.max(0.2, (cell || 100) / 100); // 주말 칸 폭 비율
  const dot = Math.max(6, Math.round(f * 1.6 * b));
  const r = (n) => Math.round(n * 100) / 100;
  const a = Math.min(1.5, Math.max(0, (height || 0) / 100));
  let rowsCss = '';
  if (a > 0 && Array.isArray(rows) && rows.length > 0) {
    const ws = rows.map(c => 1 + c); // 날짜 줄 1 + 일정 칩 수
    const mean = ws.reduce((x, y) => x + y, 0) / ws.length;
    const tpl = ws.map(x => `minmax(0, ${r(Math.max(0.15, (1 - a) + a * (x / mean)))}fr)`).join(' ');
    rowsCss = `${prefix} .cal-grid { grid-template-rows: ${tpl} !important; }`;
  }
  const cols = (weekStart === 'mon'
    ? [1, 1, 1, 1, 1, w, w]
    : [w, 1, 1, 1, 1, 1, w]).map(x => `minmax(0, ${r(x)}fr)`).join(' '); // minmax(0,…)로 내용이 길어도 열 폭이 밀리지 않게
  return `
    ${prefix} .cal-dow,
    ${prefix} .cal-grid { grid-template-columns: ${cols} !important; }
    ${rowsCss}
    ${prefix} .cal-day,
    ${prefix} .cal-day * {
      font-size: ${f}px !important;
      line-height: 1.12 !important;
    }
    ${prefix} .cal-day .rounded-full { width: ${dot}px !important; height: ${dot}px !important; }
    ${prefix} .cal-day .cal-chip-pad { padding: ${r(2 * b)}px ${r(4 * b)}px !important; }
    ${prefix} .cal-day .cal-grade-btn { font-size: ${r(f * b)}px !important; padding: ${r(1 * b)}px ${r(4 * b)}px !important; margin-right: ${r(3 * b)}px !important; }
    ${prefix} .cal-day .cal-pt-chip { font-size: ${r(f * b)}px !important; padding: ${r(1 * b)}px ${r(2 * b)}px !important; }
    ${prefix} .cal-day .cal-ot-btn { font-size: ${r(f * b)}px !important; padding: ${r(1 * b)}px ${r(3 * b)}px !important; }
  `;
}

const CalendarView = forwardRef(function CalendarView({ year: initYear, onYearChange, adminUnlocked, currentMember, jumpTarget, onJumpTargetConsumed, onJumpToCalibration }, ref) {
  const today = new Date();
  // 처음 열 때는 항상 이번 달 — 예전에는 연도만 다른 화면과 공유하는 값(initYear)을 써서, 다음 해 1월을 보다가
  // 다른 메뉴에 갔다 오면 '다음 해 + 이번 달'(예: 2027년 12월)로 열렸다.
  const [year, setYear] = useState(today.getFullYear());
  const [month, setMonth] = useState(today.getMonth() + 1);
  useEffect(() => { if (initYear !== today.getFullYear()) onYearChange?.(today.getFullYear()); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [selectedDay, setSelectedDay] = useState(null);
  // 오른쪽 사이드바 접기(팝업 모드) — 접으면 달력이 넓어지고, 날짜를 누르면 그날 일정이 팝업으로 뜬다(이 PC에 기억)
  const [sidePopup, setSidePopup] = useState(() => { try { return localStorage.getItem('em-cal-side-popup') === '1'; } catch { return false; } });
  // 팝업을 닫아도 날짜 선택은 그대로 둔다(그래야 다른 날짜의 ⇄로 일정 교체를 할 수 있다) — 닫은 날짜를 기억해 팝업만 숨긴다.
  // 고른 날짜를 다시 누르면 팝업이 다시 열리고, 팝업이 닫힌 상태에서 Esc를 누르면 선택이 풀린다.
  const [popupClosedFor, setPopupClosedFor] = useState(null);
  useEffect(() => {
    if (!sidePopup || !selectedDay) return;
    const onKey = (e) => {
      if (e.key !== 'Escape' || document.querySelector('.fixed.z-\\[150\\], .fixed.z-\\[300\\]')) return;
      if (popupClosedFor === selectedDay) setSelectedDay(null); else setPopupClosedFor(selectedDay);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sidePopup, selectedDay, popupClosedFor]);
  function toggleSidePopup() { setSidePopup(v => { const n = !v; try { localStorage.setItem('em-cal-side-popup', n ? '1' : '0'); } catch { /* 이번 화면에만 적용 */ } return n; }); }
  const [yearPts, setYearPts] = useState(null); // 연간 측정 포인트 창(연도)
  const [monTab, setMonTab] = useState('all'); // 모니터링 현황 탭: all | done | pending
  const [flashTarget, setFlashTarget] = useState(null); // { zoneId, num } — 모니터링 현황에서 클릭한 항목만 잠깐 빨갛게 깜빡임
  const flashTimerRef = useRef(null);
  // 모니터링 현황 목록에서 항목을 클릭하면 해당 날짜를 선택하고, 화면을 맨 위로
  // 스크롤해 달력과 우측 일정확인창이 바로 보이게 한 뒤, 클릭한 그 구역 항목만
  // (날짜 셀 전체나 패널 전체가 아니라) 빨갛게 깜빡여 눈에 띄게 한다. 같은 항목을
  // 연달아 클릭해도 애니메이션이 다시 시작되도록 한 번 null로 비웠다가 다음
  // 프레임에 다시 켠다.
  function flashItem(occ) {
    // 다른 달(분기 측정 등)의 일정이면 그 달로 달력을 옮긴다 — 안 그러면 우측 패널에만 나오고 달력은 그대로다
    const oy = parseInt(occ.ds.slice(0, 4), 10), om = parseInt(occ.ds.slice(5, 7), 10);
    if (oy !== year) { setYear(oy); onYearChange?.(oy); }
    if (om !== month || oy !== year) setMonth(om);
    setSelectedDay(occ.ds);
    document.querySelector('main')?.scrollTo({ top: 0, behavior: 'smooth' });
    setFlashTarget(null);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    requestAnimationFrame(() => {
      setFlashTarget({ zoneId: occ.zone.id, num: occ.measurement.num });
      flashTimerRef.current = setTimeout(() => setFlashTarget(null), 5000);
    });
  }

  // 구역별 현황 등 다른 화면에서 "특정 일정으로 이동" 요청이 오면(jumpTarget),
  // 그 날짜가 속한 년/월로 이동한 뒤 모니터링 현황과 동일하게 선택+깜빡임 처리한다.
  useEffect(() => {
    if (!jumpTarget) return;
    const { date, zoneId, num } = jumpTarget;
    const y = parseInt(date.slice(0, 4), 10), m = parseInt(date.slice(5, 7), 10);
    setYear(y);
    onYearChange?.(y);
    setMonth(m);
    flashItem({ ds: date, zone: { id: zoneId }, measurement: { num } });
    onJumpTargetConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpTarget]);

  const [calibration, setCalibration] = useState([]);
  const [zones, setZones] = useState([]);
  const [annualPlan, setAnnualPlan] = useState({});
  const [loading, setLoading] = useState(true);
  const [showOrderManager, setShowOrderManager] = useState(false);
  const [dragOverDay, setDragOverDay] = useState(null);
  // 오류/성공 알림을 각각 하나만 유지하던 방식(toast/successToast)은 긴 오류 메시지가
  // 뒤에 뜨는 성공 알림(예: 일정 변경 알람)에 가려지는 문제가 있었다. 여러 개를
  // 겹치지 않게 세로로 쌓아 각자 독립적으로 표시/소멸되도록 큐 형태로 관리한다.
  const [toasts, setToasts] = useState([]); // [{ id, type:'error'|'success', message }]
  const [groups, setGroups] = useState([]);
  const [phasePrompt, setPhasePrompt] = useState(null); // { zoneId, zoneName, nextGrade, dateStr }
  const [newGroupName, setNewGroupName] = useState('');
  const [holidayDefs, setHolidayDefs] = useState([]);
  const [completions, setCompletions] = useState(new Set());
  const [completionPrompt, setCompletionPrompt] = useState(null); // {zoneId,zoneName,grade,num,dateStr,isCompleted}
  const [compParts, setCompParts] = useState({}); // 완료된 측정의 소요시간·담당자 기록 { "zoneId_num": [{part, assignee, minutes}] }
  const [compMinutes, setCompMinutes] = useState({}); // 완료 창에서 입력 중인 소요시간(분) { micro|particle|all: '30' }
  const [compError, setCompError] = useState('');
  // 일정 담당자 — 완료 표시와 같은 키(zoneId_num). 관리자만 배정할 수 있다.
  const [assignees, setAssignees] = useState({});
  const [memberNames, setMemberNames] = useState([]);
  // 로그인한 사람 본인에게 배정된 일정만 추려 보는 필터. 꺼져 있어도 본인 담당은
  // 항상 눈에 띄게 표시되므로(👤 표식), 전체 흐름을 보면서도 내 것을 알 수 있다.
  const [onlyMine, setOnlyMine] = useState(false);
  const [groupMovePrompt, setGroupMovePrompt] = useState(null); // { dateStr, dragData, groupName, members:[{zoneId,num,min,max,label}] }
  const [todos, setTodos] = useState([]); // 할일 (측정 알람 추가 상태 확인용)
  const [tempSchedules, setTempSchedules] = useState([]);
  const [blockedDates, setBlockedDates] = useState(new Set()); // 일정비우기 날짜('yyyy-MM-dd')

  // ── 일정 초안(저장하기 전까지 미반영) ──
  // 측정일 이동/시작일 재설정/일정비우기/임시일정/일정 최적화는 로컬 상태만 바꾸고,
  // "일정 저장하기"를 눌러야 실제로 저장된다. "되돌리기"는 마지막 저장 시점으로 전체 복원한다.
  const savedSnapshotRef = useRef(null); // { zones, blockedDates, tempSchedules } (마지막 저장 상태)
  const pendingTempDeletesRef = useRef([]); // 저장 시 함께 삭제할 임시일정 id
  const [changeLog, setChangeLog] = useState([]); // [{ id, msg }] 미저장 변경 내역
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [changeSummary, setChangeSummary] = useState(null); // 저장 직후 보여줄 변경 내역 팝업 (string[])
  const [saveSyncNote, setSaveSyncNote] = useState(null); // 저장 직후 공유 동기화 업로드 결과 메시지
  const CHANGE_HISTORY_KEY = 'em-schedule-change-history';
  const CHANGE_HISTORY_MAX = 50;
  const [changeHistory, setChangeHistory] = useState(() => {
    try { return JSON.parse(localStorage.getItem(CHANGE_HISTORY_KEY)) || []; } catch { return []; }
  }); // [{ ts, changes:[msg,...] }] 저장할 때마다 누적되는 일정변경 알람 내역 (이 PC에 보관)
  const [showChangeHistory, setShowChangeHistory] = useState(false);

  // 연장·휴가 기록 — 원본은 이 PC에만 보관(백업 대상 아님). 소속 팀이 허용한 종류만 팀원에게 공유된다(publishToTeam). { 'yyyy-MM-dd': { hours, memo, leave } }
  // leave: '' | 'annual'(연차) | 'am'(오전반차) | 'pm'(오후반차)
  const OVERTIME_KEY = 'em-overtime';
  const [overtime, setOvertime] = useState(() => {
    try { return JSON.parse(localStorage.getItem(OVERTIME_KEY)) || {}; } catch { return {}; }
  });
  const [overtimeTip, setOvertimeTip] = useState(null); // 연장·휴가 배지 호버 툴팁 { x, y, date, ot }
  const [overtimeEdit, setOvertimeEdit] = useState(null); // { date, hours(연장), early(조출), memo(연장/특근 내용), earlyMemo(조출 내용), leave, workStart·workEnd(주말·공휴일 특근 'HH:MM') }
  const LEAVE_LABEL = { annual: '연차', am: '오전', pm: '오후' }; // 달력 배지·툴팁용 짧은 표기

  function saveOvertime(date, { hours = '', early = '', memo = '', earlyMemo = '', leave = '', workStart = '', workEnd = '' } = {}) {
    const next = { ...overtime };
    const h = Math.round(parseFloat(hours)); // 연장 시간은 1시간 단위(소수 없음)
    const e = Math.round(parseFloat(early)); // 조출(일찍 출근) 시간도 1시간 단위
    if (h > 0 || e > 0 || memo.trim() || earlyMemo.trim() || leave || workStart || workEnd) {
      next[date] = { hours: h > 0 ? h : 0, early: e > 0 ? e : 0, memo: memo.trim(), earlyMemo: earlyMemo.trim(), leave: leave || '', workStart: workStart || '', workEnd: workEnd || '' };
    } else {
      delete next[date];
    }
    setOvertime(next);
    try { localStorage.setItem(OVERTIME_KEY, JSON.stringify(next)); } catch { /* 저장 실패는 무시 */ }
    setOvertimeEdit(null);
    publishToTeam(next);
  }

  // 팀 공유 — 로그인한 계정이 팀에 속해 있으면, 소속 팀이 허용한 종류의 기록만 공유 데이터에 올린다.
  // 기록 원본(내용 포함)은 계속 이 PC에만 있고, 팀 설정에서 체크한 종류만 같은 팀원에게 보인다.
  const [teamInfo, setTeamInfo] = useState({ team: null, records: [] });
  function loadTeamInfo() {
    if (!currentMember) { setTeamInfo({ team: null, records: [] }); return; }
    fetchTeamRecords().then(r => setTeamInfo(r || { team: null, records: [] })).catch(() => {});
  }
  function publishToTeam(map) {
    if (!currentMember) return;
    // 이 계정이 로그인했다는 것을 main이 확실히 알고 난 뒤에 올린다(로그인 직후에는 부모의 알림이 자식 화면의
    // 효과보다 늦게 가서, 알리기 전에 먼저 올리면 "로그인 안 됨"으로 무시되는 경우가 있었다).
    setCurrentMemberOnMain(currentMember.id).catch(() => {})
      .then(() => publishTeamRecords(map))
      .then(async (r) => {
        if (r?.changed) { try { await syncAfterChange(); } catch { /* 공유 업로드 실패는 다음 주기에 다시 시도된다 */ } }
        loadTeamInfo();
      }).catch(() => {});
  }
  // 저장하지 않아도 주기적으로 맞춰 올린다(처음 로그인 직후 실패했거나 다른 계기로 못 올린 경우 대비).
  const overtimeRef = useRef(overtime);
  useEffect(() => { overtimeRef.current = overtime; }, [overtime]);
  useEffect(() => {
    if (!currentMember) return;
    const t = setInterval(() => publishToTeam(overtimeRef.current), 120000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentMember?.id]);
  // 로그인 직후·화면 진입 시 현재 기록을 한 번 맞춰 올리고(팀·공유 설정이 바뀐 경우 반영), 팀원 기록을 불러온다.
  useEffect(() => {
    if (!currentMember) return;
    // 화면에 들어올 때 공유 데이터를 한 번 더 받아와(다음 자동 동기화를 기다리지 않고) 팀원 기록을 최신으로 맞춘다.
    // 받아오기가 끝난 뒤에 올린다 — 동시에 돌리면 받아온 내용이 방금 올린 기록을 덮어쓸 수 있다.
    const pulled = window.electronAPI?.invoke?.('sync:pull');
    Promise.resolve(pulled).catch(() => {}).then(() => publishToTeam(overtime));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentMember?.id]);
  // 다른 PC의 변경을 내려받으면(동기화) 팀원 기록도 다시 불러온다.
  useEffect(() => {
    const off1 = window.electronAPI?.onDataChanged?.(() => loadTeamInfo());
    const off2 = window.electronAPI?.onSyncStatus?.((st) => { if (st && (st.type === 'updated' || st.type === 'idle')) loadTeamInfo(); });
    return () => { off1?.(); off2?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentMember?.id]);
  // 관리자가 다른 사람의 휴가를 대신 입력하기 위한 계정·팀 목록(기록 창을 열 때 관리자에게만 불러온다)
  const [adminTargets, setAdminTargets] = useState({ members: [], teams: [] });
  const [adminEdits, setAdminEdits] = useState({}); // 대신 입력한 휴가 수정 중인 값 { 기록 id: leave }
  function loadAdminTargets() {
    if (!currentMember?.isAdmin) return;
    Promise.all([fetchMembers(), fetchTeams()])
      .then(([members, teams]) => setAdminTargets({ members: members || [], teams: teams || [] }))
      .catch(() => {});
  }
  // 대신 입력한 휴가(byAdmin) — 대상 계정·날짜의 현재 값
  const adminLeaveOf = (username, date) => (teamInfo.records || []).find(r => r.byAdmin && r.username === username && r.date === date)?.leave || '';
  async function saveAdminLeave(date, username, leave) {
    const r = await adminSetTeamRecord({ username, date, leave: leave || '' });
    if (!r?.ok) { showError(r?.error || '저장하지 못했습니다'); return; }
    setOvertimeEdit(null);
    try { await syncAfterChange(); } catch { /* 공유 설정이 없으면 이 PC에만 반영 */ }
    loadTeamInfo();
  }

  // TEST 업무 배치판의 업무 — 해당 요일(매일·주간·월간) 또는 기한인 날에 자동으로 달력에 올라온다.
  // 관리자와 TEST 메뉴 권한이 있는 계정에게만 보인다.
  const [boardInfo, setBoardInfo] = useState({ board: null, staff: [] });
  const canSeeBoard = !!currentMember && (currentMember.isAdmin || (currentMember.allowedTabs || []).includes('test'));
  function loadBoardInfo() {
    Promise.all([fetchWeeklyBoard().catch(() => null), fetchWeeklyDuty().catch(() => null)])
      .then(([board, duty]) => setBoardInfo({ board, staff: Array.isArray(duty?.staff) ? duty.staff : [] }));
  }
  useEffect(() => {
    if (!canSeeBoard) return;
    loadBoardInfo();
    const off = window.electronAPI?.onDataChanged?.(() => loadBoardInfo());
    return () => { off?.(); };
  }, [canSeeBoard]);
  const boardTasksFor = (dateStr) => (canSeeBoard && boardInfo.board ? boardTasksOn(boardInfo.board, boardInfo.staff, dateStr, !!holidays[dateStr]) : []);

  // 날짜별 팀원 기록 — 한 사람 한 날짜 한 줄
  const teamByDate = useMemo(() => {
    const map = {};
    if (!currentMember) return map; // 로그아웃 상태에서는 팀원 기록을 보여주지 않는다
    const recs = teamInfo.records || [];
    // 같은 사람이 본인도 같은 휴가를 기록해 두었으면, 관리자가 대신 입력한 같은 휴가는 중복이라 한 번만 보여준다.
    const ownKey = new Set(recs.filter(r => !r.byAdmin && r.leave).map(r => `${r.username}|${r.date}|${r.leave}`));
    recs.forEach(r => {
      if (r.byAdmin && r.leave && ownKey.has(`${r.username}|${r.date}|${r.leave}`)) return;
      (map[r.date] = map[r.date] || []).push(r);
    });
    return map;
  }, [teamInfo, currentMember]);

  // 이번에 보고 있는 달의 조출·연장 시간 합계(이 PC에 기록한 값 기준)
  const otMonthPrefix = `${year}-${String(month).padStart(2, '0')}-`;
  const otTotals = Object.entries(overtime).reduce((acc, [d, v]) => {
    if (d.startsWith(otMonthPrefix)) { acc.early += v.early || 0; acc.hours += v.hours || 0; }
    return acc;
  }, { early: 0, hours: 0 });

  function recordChangeHistory(changes) {
    setChangeHistory(prev => {
      const next = [{ ts: new Date().toISOString(), changes, source: 'local' }, ...prev].slice(0, CHANGE_HISTORY_MAX);
      try { localStorage.setItem(CHANGE_HISTORY_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }

  function logChange(msg) {
    setChangeLog(prev => [...prev, { id: `${prev.length}-${Math.random().toString(36).slice(2)}`, msg }]);
  }

  // 같은 항목(key)을 저장 전에 여러 번 옮기면(예: 6일→7일→8일) 매번 별도 항목으로
  // 남기지 않고, 항상 "최초 시작 위치 → 최종 위치" 한 건으로만 남긴다. 원래
  // 위치로 되돌아오면(6일→7일→6일) 실질적인 변경이 없으므로 항목 자체를 지운다.
  function logMoveChange(key, label, from, to, suffix = '') {
    setChangeLog(prev => {
      const idx = prev.findIndex(e => e.key === key);
      if (idx >= 0) {
        const origFrom = prev[idx].from;
        if (String(origFrom) === String(to)) return [...prev.slice(0, idx), ...prev.slice(idx + 1)];
        const merged = { ...prev[idx], to, msg: `${label}: ${origFrom} → ${to}${suffix}` };
        return [...prev.slice(0, idx), merged, ...prev.slice(idx + 1)];
      }
      if (String(from) === String(to)) return prev;
      return [...prev, { id: `${prev.length}-${Math.random().toString(36).slice(2)}`, key, from, to, msg: `${label}: ${from} → ${to}${suffix}` }];
    });
  }
  // changeLog를 마운트-1회성 effect(useEffect(...,[]))의 클로저에서도 최신값으로 읽기 위한 ref
  const changeLogRef = useRef([]);
  useEffect(() => { changeLogRef.current = changeLog; }, [changeLog]);

  const [addSchedPopup, setAddSchedPopup] = useState(null); // { date }
  const [addSchedName, setAddSchedName] = useState('');
  const [addSchedPts, setAddSchedPts] = useState({ surface: '', float: '', fall: '', particle: '' });
  const [editingTempId, setEditingTempId] = useState(null); // 임시일정 이름 수정 중인 id
  const [editingTempName, setEditingTempName] = useState('');
  const [deleteTempPrompt, setDeleteTempPrompt] = useState(null); // 삭제 확인 대기 중인 임시일정
  const [editingZoneNameId, setEditingZoneNameId] = useState(null); // 모니터링 현황에서 구역명 수정 중인 zone.id
  const [editingZoneName, setEditingZoneName] = useState('');
  const [chipColors, setChipColors] = useState(() => {
    try {
      const saved = localStorage.getItem('em-chip-colors');
      return saved ? { ...DEFAULT_CHIP_COLORS, ...JSON.parse(saved) } : { ...DEFAULT_CHIP_COLORS };
    } catch { return { ...DEFAULT_CHIP_COLORS }; }
  });
  const [colorPicker, setColorPicker] = useState(null); // { key, label, type:'cat'|'grade', x, y }
  const colorPickerRef = useRef(null);
  const printAreaRef = useRef(null); // 인쇄 영역 — 인쇄 직전 크기를 재서 한 페이지에 맞게 축소
  const [calHeight, setCalHeight] = useState(null); // 달력 카드의 실제 렌더링 높이(px) — 모니터링 현황 목록 높이 상한에 사용
  useEffect(() => {
    const el = printAreaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(entries => {
      const h = entries[0]?.contentRect?.height;
      if (h) setCalHeight(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [optimizePopup, setOptimizePopup] = useState(false);
  const [viewMode, setViewMode] = useState('calendar'); // 'calendar' | 'table'

  // 주 시작 요일 — 아래 인쇄 배율 미리보기(셀 비율)가 의존하므로 그보다 먼저 선언해야 한다.
  const [weekStart, setWeekStart] = useState(() => {
    try { return localStorage.getItem('em-week-start') || 'sun'; } catch { return 'sun'; }
  });

  // 인쇄 배율 — 기본은 자동 맞춤(달력은 실측 후 글씨를 줄여 한 페이지에 맞춤,
  // 표는 자연스럽게 흐름). 수동으로 켜면 자동 계산을 건너뛰고 사용자가 고른
  // 배율(zoom)을 그대로 적용한다. 이 PC에 마지막 선택을 기억해둔다.
  const [showPrintScale, setShowPrintScale] = useState(false);
  const [printScaleMode, setPrintScaleMode] = useState(() => {
    try { return JSON.parse(localStorage.getItem('em-print-scale'))?.mode === 'manual' ? 'manual' : 'auto'; } catch { return 'auto'; }
  });
  // 글씨(percent — 예전 저장값과 호환) / 버튼 / 스케일 배율을 각각 따로 저장한다.
  const loadScalePref = (key) => {
    try { const v = JSON.parse(localStorage.getItem('em-print-scale'))?.[key]; return Number.isFinite(v) ? v : 100; } catch { return 100; }
  };
  const [printScalePercent, setPrintScalePercent] = useState(() => loadScalePref('percent')); // 글씨 배율
  const [printButtonPercent, setPrintButtonPercent] = useState(() => loadScalePref('button')); // 버튼 배율
  const [printShowGrade, setPrintShowGrade] = useState(() => { // 인쇄에 등급 버튼 표시
    try { return JSON.parse(localStorage.getItem('em-print-scale'))?.showGrade !== false; } catch { return true; }
  });
  const [printShowRound, setPrintShowRound] = useState(() => { // 인쇄에 일정 뒤 회차 [1/12] 표시
    try { return JSON.parse(localStorage.getItem('em-print-scale'))?.showRound !== false; } catch { return true; }
  });
  const [printShowOt, setPrintShowOt] = useState(() => { // 인쇄에 근무시간(연장·휴가 기록) 배지 표시 — 기본 꺼짐
    try { return JSON.parse(localStorage.getItem('em-print-scale'))?.showOt === true; } catch { return false; }
  });
  const [printShowLegend, setPrintShowLegend] = useState(() => { // 인쇄에 하단 범례 표시
    try { return JSON.parse(localStorage.getItem('em-print-scale'))?.showLegend !== false; } catch { return true; }
  });
  // 화면의 달력·표에서 완료 일정의 취소선·흐림을 보일지(꺼도 완료 처리 자체는 그대로). 인쇄 설정과는 별개.
  const [showDoneMarks, setShowDoneMarks] = useState(() => {
    try { return localStorage.getItem('em-show-done-marks') !== '0'; } catch { return true; }
  });
  useEffect(() => {
    try { localStorage.setItem('em-show-done-marks', showDoneMarks ? '1' : '0'); } catch { /* ignore */ }
  }, [showDoneMarks]);
  // 화면 달력에서 토·일 칸의 폭을 절반으로 줄여 평일 칸을 넓게 보기(인쇄에는 영향 없음 — 인쇄는 인쇄 설정의 가로 비율).
  // 이번 달에 '시작하는'(첫 측정) / '끝나는'(마지막 측정) 일정만 강조하고 나머지는 흐리게 — null이면 평소대로
  // 시작·끝나는 일정 강조는 따로 켜고 끈다(둘 다 켜면 함께 강조)
  const [focus, setFocus] = useState({ start: false, end: false });
  const focusOn = focus.start || focus.end;
  const [narrowWeekend, setNarrowWeekend] = useState(() => {
    try { return localStorage.getItem('em-narrow-weekend') === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('em-narrow-weekend', narrowWeekend ? '1' : '0'); } catch { /* ignore */ }
  }, [narrowWeekend]);
  const [printShowDone, setPrintShowDone] = useState(() => { // 인쇄에 완료 표시(취소선·흐림·완료 배지) 표시
    try { return JSON.parse(localStorage.getItem('em-print-scale'))?.showDone !== false; } catch { return true; }
  });
  const [printCellPercent, setPrintCellPercent] = useState(() => loadScalePref('cell')); // 셀 비율(주말 칸 폭, 달력)
  const [printHeightPercent, setPrintHeightPercent] = useState(() => { // 높이 배율(0 = 모든 주 같은 높이)
    try { const v = JSON.parse(localStorage.getItem('em-print-scale'))?.height; return Number.isFinite(v) ? v : 0; } catch { return 0; }
  });
  const [printZoomPercent, setPrintZoomPercent] = useState(() => loadScalePref('zoom')); // 표 보기 전체 크기
  useEffect(() => {
    try { localStorage.setItem('em-print-scale', JSON.stringify({ mode: printScaleMode, percent: printScalePercent, button: printButtonPercent, cell: printCellPercent, height: printHeightPercent, zoom: printZoomPercent, showGrade: printShowGrade, showRound: printShowRound, showOt: printShowOt, showLegend: printShowLegend, showDone: printShowDone })); } catch { /* ignore */ }
  }, [printScaleMode, printScalePercent, printButtonPercent, printCellPercent, printHeightPercent, printZoomPercent, printShowGrade, printShowRound, printShowOt, printShowLegend, printShowDone]);

  // 수동 배율 미리보기 — 실제 인쇄와 똑같은 .print-portal 레이아웃 규칙을 쓰는
  // 달력 사본을 배율 설정 팝오버 안에 작게(transform:scale) 그려서, 인쇄해보지
  // 않고도 화면에서 바로 확인할 수 있게 한다. 배율을 바꿀 때마다 다시 그린다.
  const printPreviewRef = useRef(null);
  const PRINT_PREVIEW_W = 1100, PRINT_PREVIEW_H = 760, PRINT_PREVIEW_BOX_W = 960;
  // 표 인쇄 미리보기 폭(A4 세로 인쇄영역 = 210mm − 좌우 12mm = 186mm ≈ 703px)과 한 페이지 높이(297 − 24 = 273mm ≈ 1032px)
  const TABLE_PREVIEW_W = 703, TABLE_PREVIEW_PAGE_H = 1032, TABLE_PREVIEW_BOX_W = 760;
  useEffect(() => {
    if (!showPrintScale) return;
    const src = printAreaRef.current;
    const container = printPreviewRef.current;
    if (!src || !container) return;
    let cancelled = false;
    container.innerHTML = '';
    const clone = src.cloneNode(true);
    clone.style.transform = 'none';
    clone.classList.remove('hide-done-marks', 'narrow-weekend-sun', 'narrow-weekend-mon'); // 화면 전용 표시 설정은 인쇄 복제본에서 뗀다(인쇄 설정을 따름)
    const styleTag = document.createElement('style');
    container.appendChild(styleTag);
    container.appendChild(clone);
    const P = '.print-portal.print-preview-box';
    const toggle = printToggleCss(P, { showGrade: printShowGrade, showRound: printShowRound, showOt: printShowOt, showLegend: printShowLegend, showDone: printShowDone });
    if (viewMode === 'table') {
      // 실제 표 인쇄와 같은 규칙 — 높이 제한 없이 표 전체가 흐르고(여러 페이지), 수동이면 zoom 적용
      styleTag.textContent = `
        ${P} .print-area { height: auto !important; max-height: none !important; overflow: visible !important; ${printScaleMode === 'manual' ? `zoom: ${printZoomPercent}% !important;` : ''} }
        ${toggle}
      `;
    } else if (printScaleMode === 'manual') {
      styleTag.textContent = manualCalendarCss(P, { font: printScalePercent, button: printButtonPercent, cell: printCellPercent, height: printHeightPercent, rows: weekChipCounts(clone), weekStart }) + toggle;
    } else {
      // 자동 맞춤 — handlePrint와 같은 방식으로, 각 날짜 칸이 넘치지 않을 때까지 글씨를 8px에서 0.5px씩 줄여
      // 실제 인쇄가 잡을 글씨 크기를 미리 보여준다.
      (async () => {
        const cells = clone.querySelectorAll('.cal-day');
        for (let fontPx = 8; fontPx >= 4; fontPx -= 0.5) {
          const dotPx = Math.max(8, Math.round(fontPx * 1.6));
          styleTag.textContent = `
            ${P} .cal-day, ${P} .cal-day * { font-size: ${fontPx}px !important; line-height: 1.12 !important; }
            ${P} .cal-day .rounded-full { width: ${dotPx}px !important; height: ${dotPx}px !important; }
            ${toggle}
          `;
          await new Promise(r => requestAnimationFrame(() => r()));
          if (cancelled) return;
          if (!Array.from(cells).some(cell => cell.scrollHeight > cell.clientHeight + 1)) break;
        }
      })();
    }
    return () => { cancelled = true; };
  }, [showPrintScale, printScaleMode, viewMode, printScalePercent, printButtonPercent, printCellPercent, printHeightPercent, printZoomPercent, printShowGrade, printShowRound, printShowOt, printShowLegend, printShowDone, weekStart]);
  const [optimizeCapacities, setOptimizeCapacities] = useState(() => {
    try {
      const saved = localStorage.getItem('em-daily-capacities');
      return saved ? JSON.parse(saved) : { surface: '', float: '', fall: '', particle: '', combined: '' };
    } catch { return { surface: '', float: '', fall: '', particle: '', combined: '' }; }
  });
  const [optimizing, setOptimizing] = useState(false);
  const [calSettingsPopup, setCalSettingsPopup] = useState(false);
  const [showMonPopup, setShowMonPopup] = useState(false); // 상단 "모니터링" 카드 클릭 시 하단 현황을 팝업으로
  const [showCalibPopup, setShowCalibPopup] = useState(false); // 상단 "교정 예정일" 카드 클릭 시 이번 달 교정 목록을 팝업으로
  const [hoverTip, setHoverTip] = useState(null); // 일정 칩에 마우스를 올렸을 때 보이는 디자인된 툴팁
  // 일정 칩을 드래그하는 동안 월 표시줄의 ‹ › 위에 잠깐 올려두면 달이 넘어가, 다른 달
  // 날짜로 옮길 수 있게 한다(옮긴 날짜가 측정주기 밖이면 기존처럼 오류로 막힌다).
  const [chipDragging, setChipDragging] = useState(false);
  const chipDraggingRef = useRef(false);
  const flipTimerRef = useRef(null);
  const navRef = useRef({});
  const [scheduleConfig, setScheduleConfigState] = useState(() => mergeScheduleConfig(null));
  const [cycleCatTab, setCycleCatTab] = useState('공조');

  function applyScheduleConfig(nextCfg) {
    setScheduleConfig(nextCfg);          // 모듈 변수 즉시 반영(계산 함수가 최신값 사용)
    setScheduleConfigState(nextCfg);     // 상태 변경 → 달력 재계산
    saveScheduleConfig(nextCfg);         // 영구 저장
  }

  function editCyclePhase(cat, grade, idx, field, value) {
    const next = JSON.parse(JSON.stringify(scheduleConfig));
    const phase = next[cat][grade][idx];
    if (field === 'type') {
      phase.type = value;
      if (value === 'monthly' || value === 'quarterly') phase.intervalDays = null;
      else if (phase.intervalDays == null) phase.intervalDays = DEFAULT_INTERVAL[value];
    } else if (field === 'count') {
      phase.count = Math.max(1, parseInt(value) || 1);
    } else if (field === 'intervalDays') {
      phase.intervalDays = Math.max(1, parseInt(value) || 1);
    }
    applyScheduleConfig(next);
  }

  function addCyclePhase(cat, grade) {
    const next = JSON.parse(JSON.stringify(scheduleConfig));
    if (!next[cat][grade]) next[cat][grade] = [];
    next[cat][grade].push({ count: 1, intervalDays: 14, type: 'biweekly' });
    applyScheduleConfig(next);
  }

  function removeCyclePhase(cat, grade, idx) {
    const next = JSON.parse(JSON.stringify(scheduleConfig));
    next[cat][grade].splice(idx, 1);
    applyScheduleConfig(next);
  }

  function resetCycleCategory(cat) {
    const next = JSON.parse(JSON.stringify(scheduleConfig));
    next[cat] = JSON.parse(JSON.stringify(DEFAULT_SCHEDULE_SPECS[cat]));
    applyScheduleConfig(next);
  }

  function changeWeekStart(value) {
    setWeekStart(value);
    try { localStorage.setItem('em-week-start', value); } catch {}
  }

  const holidays = useMemo(() => buildHolidayMap(holidayDefs, year - 1, year + 1), [holidayDefs, year]);

  // 일정 계산용 회피 맵: 공휴일 + 일정비우기(차단) 날짜 → 자동 배치가 해당일을 피함
  const scheduleAvoid = useMemo(() => {
    const m = { ...holidays };
    blockedDates.forEach(d => { if (!m[d]) m[d] = '일정비우기'; });
    return m;
  }, [holidays, blockedDates]);

  // 구역/그룹/공휴일/완료/임시일정/측정주기설정/일정비우기는 월·연도와 무관한 전역 데이터라
  // 마운트 시 한 번만 불러온다. (매번 다시 불러오면 저장하지 않은 일정 초안이 사라지므로)
  // 일정 담당자 배정(관리자 전용) — 완료 표시처럼 "일정 저장하기"를 거치지 않고
  // 바로 저장한 뒤 조용히 공유에 올린다.
  async function assignSchedule(zoneId, num, name, part) {
    const key = `${zoneId}_${num}${part ? ':' + part : ''}`;
    setAssignees(prev => {
      const next = { ...prev };
      if (name) next[key] = name; else delete next[key];
      return next;
    });
    try {
      await setScheduleAssignee(zoneId, num, name, part);
      silentSyncUpload();
    } catch { /* 저장 실패해도 화면 표시는 되돌리지 않는다 — 다음 동기화 때 정정됨 */ }
  }

  // 담당자 후보 = 등록된 로그인 계정 목록
  useEffect(() => {
    fetchMembers().then(ms => setMemberNames((ms || []).map(m => m.username))).catch(() => {});
  }, []);

  // 처음 열 때 구역·일정 데이터를 불러온다. 하나라도 실패하면(앱이 막 켜지거나 동기화 중인 순간 등) 예전에는
  // 아무것도 표시하지 않은 채 멈춰 있어서, 껐다 켜거나 새로고침해야 일정이 보였다 — 잠시 뒤 몇 번 다시 시도한다.
  const [initLoadError, setInitLoadError] = useState(false);
  const [initLoadTry, setInitLoadTry] = useState(0);
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetchZones(),
      fetchGroups(),
      fetchHolidays(),
      fetchCompletions(),
      fetchTempSchedules(),
      fetchScheduleConfig(),
      fetchBlockedDates(),
      fetchScheduleAssignees(),
    ]).then(([zns, grps, hols, comps, temps, schedCfg, blocked, assigns]) => {
      if (cancelled) return;
      if (!Array.isArray(zns)) throw new Error('구역 목록을 읽지 못했습니다');
      setInitLoadError(false);
      const mergedCfg = mergeScheduleConfig(schedCfg);
      setScheduleConfig(mergedCfg);
      setScheduleConfigState(mergedCfg);
      // 레거시 '청정등급' 분류 → '공조'로 이관 (청정등급은 이제 각 일정의 속성)
      const legacy = zns.filter(z => z.category === '청정등급');
      if (legacy.length) {
        legacy.forEach(z => upsertZone({ ...z, category: '공조' }));
        zns = zns.map(z => z.category === '청정등급' ? { ...z, category: '공조' } : z);
      }
      const blockedSet = new Set(blocked || []);
      setZones(zns);
      setGroups(grps);
      setHolidayDefs(hols);
      setCompletions(new Set(comps.map(c => `${c.zoneId}_${c.num}`)));
      setCompParts(Object.fromEntries(comps.filter(c => Array.isArray(c.parts)).map(c => [`${c.zoneId}_${c.num}`, c.parts])));
      setAssignees(assigns || {});
      setTempSchedules(temps);
      setBlockedDates(blockedSet);
      savedSnapshotRef.current = { zones: zns, blockedDates: blockedSet, tempSchedules: temps };
      // 월별 모니터링에 입력한 측정포인트를 구역 points_*로 backfill (비어있는 구역만)
      backfillZonePointsFromMonitoring(zns, [year - 1, year, year + 1])
        .then(({ zones: filled, changed }) => {
          if (changed) {
            setZones(filled);
            if (savedSnapshotRef.current) savedSnapshotRef.current.zones = filled;
          }
        })
        .catch(() => {});
    }).catch(() => {
      if (cancelled) return;
      if (initLoadTry < 3) setTimeout(() => { if (!cancelled) setInitLoadTry(n => n + 1); }, 1500 * (initLoadTry + 1));
      else setInitLoadError(true);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initLoadTry]);

  // 달력에 표시할 월별 데이터(교정/모니터링 실적/AHU 계획)는 월 이동 시마다 새로 불러온다.
  useEffect(() => {
    // 드래그 중 달이 넘어갈 때 스피너로 바꾸면 끌고 있는 칩이 사라져 드래그가 끊기므로 건너뛴다.
    if (!chipDraggingRef.current) setLoading(true);
    setSelectedDay(null);
    Promise.all([
      fetchCalibration(),
      fetchAnnualPlan(year),
    ]).then(([cal, plan]) => {
      setCalibration(cal);
      setAnnualPlan(plan);
      setLoading(false);
    }).catch(() => setLoading(false));
  }, [year, month]);

  // 순서/그룹 관리 — Electron 별도 창(항상 위) 우선, 없으면 인앱 오버레이
  function openOrderManagerPopup() {
    if (!requireAdmin()) return;
    if (window.electronAPI?.openOrderManager) {
      window.electronAPI.openOrderManager();
    } else {
      setShowOrderManager(true);
    }
  }

  // 화면에 보이는 데이터 전체를 다시 불러온다 (별도 창 저장 또는 공유 동기화로 데이터가
  // 바뀌었을 때 호출됨) — 이전에는 구역/그룹/공휴일만 새로고침해서 공유 동기화로 받은
  // 교정·완료·임시일정·일정비우기 등은 다른 화면에 갔다 와야만(재마운트) 반영됐다.
  // 저장하지 않은 일정 초안(측정일 이동 등)이 있으면 그 초안이 걸린 구역/일정비우기/
  // 임시일정은 덮어쓰지 않는다 (초안 유실 방지). 나머지는 초안과 무관하므로 항상 반영.
  async function reloadZonesGroups() {
    try {
      const [zns, grps, hols, comps, temps, blocked, cal, plan, schedCfg, tds, assigns] = await Promise.all([
        fetchZones(), fetchGroups(), fetchHolidays(), fetchCompletions(), fetchTempSchedules(),
        fetchBlockedDates(), fetchCalibration(), fetchAnnualPlan(year),
        fetchScheduleConfig(), fetchTodos(), fetchScheduleAssignees(),
      ]);
      setGroups(grps);
      setHolidayDefs(hols);
      setCompletions(new Set(comps.map(c => `${c.zoneId}_${c.num}`)));
      setCompParts(Object.fromEntries(comps.filter(c => Array.isArray(c.parts)).map(c => [`${c.zoneId}_${c.num}`, c.parts])));
      setAssignees(assigns || {});
      setCalibration(cal);
      setAnnualPlan(plan);
      if (schedCfg) {
        const merged = mergeScheduleConfig(schedCfg);
        setScheduleConfig(merged);
        setScheduleConfigState(merged);
      }
      setTodos(tds);
      if (changeLogRef.current.length > 0) {
        // 저장 안 한 일정 초안은 지키되, 다른 창에서 한 마감/마감 취소만은 바로 반영한다 — 안 그러면 초안에 남은
        // 마감 전 구역이 "일정 저장하기" 때 그대로 저장돼 마감이 풀리고 일정에 다시 나타났다.
        const freshById = new Map(zns.map(z => [z.id, z]));
        const CK = ['closed_at', 'closed_note', 'closed_on'];
        const withClosed = (z) => {
          const f = freshById.get(z?.id);
          if (!z || !f || (f.closed_at || '') === (z.closed_at || '')) return z;
          const n = { ...z };
          CK.forEach(k => { if (f[k] == null) delete n[k]; else n[k] = f[k]; });
          return n;
        };
        const snap = savedSnapshotRef.current;
        if (snap) {
          const snapById = new Map(snap.zones.map(z => [z.id, z]));
          const nextState = [], nextSnap = new Map();
          zones.forEach(z => {
            const sz = snapById.get(z.id);
            if (sz === z) { const n = withClosed(z); nextState.push(n); nextSnap.set(z.id, n); } // 초안 없는 구역: 같은 객체 유지
            else { nextState.push(withClosed(z)); if (sz) nextSnap.set(z.id, withClosed(sz)); }
          });
          setZones(nextState);
          savedSnapshotRef.current = { ...snap, zones: snap.zones.map(z => nextSnap.get(z.id) || z) };
        }
        showError('저장하지 않은 일정 변경사항이 있어 외부 변경 내용을 반영하지 않았습니다(마감 변경만 반영). 저장하거나 되돌린 뒤 새로고침하세요.');
        return;
      }
      const blockedSet = new Set(blocked || []);
      setZones(zns);
      setBlockedDates(blockedSet);
      setTempSchedules(temps);
      savedSnapshotRef.current = { zones: zns, blockedDates: blockedSet, tempSchedules: temps };
    } catch { /* ignore */ }
  }

  // 별도 창에서 데이터 변경 시, 또는 공유 동기화로 원격 변경을 받아왔을 때 메인 창 새로고침.
  // Ctrl+P(맥은 ⌘P): 인쇄 설정 창을 연다. 창이 이미 열려 있으면 한 번 더 누를 때 바로 인쇄(PDF)한다.
  const printKeyRef = useRef(null);
  useEffect(() => {
    printKeyRef.current = () => {
      if (showPrintScale) { setShowPrintScale(false); handlePrint(); }
      else setShowPrintScale(true);
    };
  });
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || (e.key || '').toLowerCase() !== 'p') return;
      e.preventDefault();
      if (document.body.classList.contains('is-printing')) return; // 인쇄 준비 중에는 무시
      printKeyRef.current?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // 데이터가 바뀌었다는 알림이 오면 '가장 최근 화면 상태'의 reloadZonesGroups를 부른다.
  // 예전에는 구독할 때(처음 열 때·달을 바꿀 때) 만든 함수를 그대로 써서, 그 안의 zones가 그 시점 값(처음엔 빈 목록)에
  // 머물러 있었다 — 저장 안 한 초안이 있을 때 알림이 오면 구역 목록이 빈 목록으로 바뀌어 달력 일정이 전부 사라졌다.
  const reloadRef = useRef(null);
  useEffect(() => { reloadRef.current = reloadZonesGroups; });
  useEffect(() => {
    if (!window.electronAPI?.onDataChanged) return;
    return window.electronAPI.onDataChanged(() => { reloadRef.current?.(); });
  }, []);

  // 할일(측정 알람) 로드
  useEffect(() => { fetchTodos().then(setTodos).catch(() => {}); }, []);

  // 측정 → 할일 srcKey (중복 방지)
  const measTodoKey = (zone, m, dateStr) => `meas:${zone.id}:${m.num}:${dateStr}`;
  const hasMeasTodo = (zone, m, dateStr) => todos.some(t => t.srcKey === measTodoKey(zone, m, dateStr));

  // 측정 일정을 그 날의 할일(알람)로 추가/해제 토글
  async function toggleMeasTodo(zone, m, dateStr) {
    // 할일 알람 추가/해제는 개인 로컬 할일일 뿐 공유 일정을 바꾸지 않으므로
    // 관리자 잠금 해제 없이도 사용할 수 있게 한다.
    const key = measTodoKey(zone, m, dateStr);
    const existing = todos.find(t => t.srcKey === key);
    if (existing) {
      await deleteTodo(existing.id);
      setTodos(prev => prev.filter(t => t.id !== existing.id));
    } else {
      const todo = {
        title: `${zone.name}[${zone.grade}] ${m.num}회차 측정`,
        date: dateStr, time: '09:00', alarmEnabled: true, repeat: 'none', interval: 1,
        note: '측정 일정 알람', srcKey: key, completedDates: [],
      };
      const saved = await upsertTodo(todo);
      setTodos(prev => [...prev, saved]);
    }
    window.electronAPI?.notifyDataChanged?.();
  }

  // 해당 날짜의 모든 측정을 한 번에 할일(알람)로 추가
  async function addAllMeasTodos(dateStr) {
    const evts = scheduleByDate[dateStr] || [];
    const toAdd = evts.filter(({ zone, measurement }) => !hasMeasTodo(zone, measurement, dateStr));
    if (toAdd.length === 0) { showSuccess('이미 모든 일정이 할일에 추가되어 있습니다.'); return; }
    const added = [];
    for (const { zone, measurement } of toAdd) {
      try {
        const saved = await upsertTodo({
          title: `${zone.name}[${zone.grade}] ${measurement.num}회차 측정`,
          date: dateStr, time: '09:00', alarmEnabled: true, repeat: 'none', interval: 1,
          note: '측정 일정 알람', srcKey: measTodoKey(zone, measurement, dateStr), completedDates: [],
        });
        added.push(saved);
      } catch { /* ignore */ }
    }
    setTodos(prev => [...prev, ...added]);
    window.electronAPI?.notifyDataChanged?.();
    showSuccess(`${added.length}건을 할일 알람(09:00)에 추가했습니다.`);
  }

  // 관리자 잠금 해제 상태(adminUnlocked)가 아니면 일정 변경/일정 관리 권한이 모두 막힌다.
  // 허용: 월별 이동, 표/달력 보기 전환, 일정 클릭 시 해당일 일정목록 확인(읽기 전용).
  function requireAdmin() {
    if (!adminUnlocked) { showError('관리자 잠금 해제가 필요합니다.'); return false; }
    return true;
  }

  useEffect(() => {
    if (!colorPicker) return;
    function onMouseDown(e) {
      if (colorPickerRef.current && !colorPickerRef.current.contains(e.target)) setColorPicker(null);
    }
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [colorPicker]);

  // ── 일정 우클릭 메뉴: 측정 요일 · 이 구역만의 측정주기 ──
  // 변경은 다른 일정 편집처럼 초안이며 "일정 저장하기"를 눌러야 반영된다(관리자).
  const [zoneMenu, setZoneMenu] = useState(null); // { x, y, zoneId, num, type, nth, mode: 'nth'(N번째 요일) | 'day'(매월 N일) }
  const UNIT_KR = { day: '일', week: '주', month: '개월', quarter: '분기', half: '반기', year: '년' };
  const describeSpec = (spec) => (spec || []).map(p => {
    const unit = p.unit || ({ daily: 'day', weekly: 'week', biweekly: 'week', monthly: 'month', quarterly: 'month' }[p.type] || 'day');
    const interval = p.unit ? (p.interval ?? 1) : (p.type === 'biweekly' ? 2 : p.type === 'quarterly' ? 3 : 1);
    const count = p.count || '';
    return `${interval > 1 ? `${interval}${UNIT_KR[unit]}마다` : `매${UNIT_KR[unit] === '개월' ? '월' : UNIT_KR[unit]}`} ${count}회`;
  }).join(' → ');
  function openZoneMenu(e, zone, measurement) {
    e.preventDefault(); e.stopPropagation();
    setHoverTip(null);
    if (!requireAdmin()) return;
    const x = Math.min(e.clientX, window.innerWidth - 300), y = Math.min(e.clientY, window.innerHeight - 420);
    setZoneMenu({ x: Math.max(8, x), y: Math.max(8, y), zoneId: zone.id, num: measurement.num, type: measurement.type,
      // 몇 번째 주: 이미 정한 규칙이 있으면 그대로(주 지정 없이 요일만이면 null), 없으면 그 회차의 주차를 미리 선택
      nth: zone.monthly_weekday_rule ? (zone.monthly_weekday_rule.nth || null) : Math.min(4, Math.ceil(measurement.date.getDate() / 7)),
      mode: zone.monthly_day_rule ? 'day' : 'nth' });
  }
  useEffect(() => {
    if (!zoneMenu) return;
    const onKey = (e) => { if (e.key === 'Escape') setZoneMenu(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoneMenu]);
  const DOW_KR_FULL = ['일', '월', '화', '수', '목', '금', '토'];
  // 시작일·요일 규칙 등을 바꿀 때 완료한 측정은 그 날에 그대로 두고, 새 일정에서 그 날짜가 속한 주기의 회차 번호를 받게 한다
  // (같은 주기에 완료 일정과 새 일정이 겹치지 않게). 화면의 완료 표시 번호도 함께 옮긴다(초안 — 저장 시 같은 계산으로 실제 기록을 옮김).
  function applyDoneRemapDraft(prevZ, nextZ) {
    const pre = `${prevZ.id}_`;
    const done = new Set([...completions].filter(k => k.startsWith(pre)).map(k => Number(k.slice(pre.length))));
    if (!done.size) { const o = { ...nextZ }; delete o.done_pins; return o; }
    const { pins, map, zone: adj } = remapDoneForReschedule(prevZ, nextZ, done, scheduleAvoid);
    const moved = Object.entries(map).filter(([o, n]) => Number(o) !== Number(n));
    if (moved.length) setCompletions(prev => { const st = new Set(prev); moved.forEach(([o]) => st.delete(`${pre}${o}`)); moved.forEach(([, n]) => st.add(`${pre}${n}`)); return st; });
    const out = { ...nextZ, start_num: adj.start_num ?? nextZ.start_num };
    if (out.start_num == null) delete out.start_num;
    if (Object.keys(pins).length) out.done_pins = pins; else delete out.done_pins;
    return out;
  }
  function editZoneDraft(zoneId, fn, msg) {
    const cur = zones.find(z => z.id === zoneId);
    if (cur) { const next = applyDoneRemapDraft(cur, fn(cur)); setZones(prev => prev.map(z => (z.id === zoneId ? next : z))); }
    logChange(msg);
    showSuccess(`${msg} — "일정 저장하기"를 눌러야 반영됩니다.`);
    setZoneMenu(null);
  }
  // 매주(일간) 측정: 시작일을 같은 주(월~일)의 고른 요일로 옮긴다 → 이후 회차가 모두 그 요일에 잡힌다
  function setZoneWeekday(zone, dow) {
    if (!zone.schedule_start) return;
    const d = new Date(zone.schedule_start + 'T00:00:00');
    const monday = new Date(d); monday.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    const nd = new Date(monday); nd.setDate(monday.getDate() + ((dow + 6) % 7));
    const ns = format(nd, 'yyyy-MM-dd');
    editZoneDraft(zone.id, z => ({ ...z, schedule_start: ns, schedule_overrides: {} }), `${zone.name}[${zone.grade}] 측정 요일: 매주 ${DOW_KR_FULL[dow]}요일 (시작일 ${zone.schedule_start} → ${ns})`);
  }
  // 매월 측정: N번째 무슨 요일 규칙
  function setZoneMonthlyRule(zone, nth, dow) {
    const rule = dow == null ? null : { nth: nth || null, dow };
    const nthTxt = (n) => (n === 5 ? '마지막 ' : n ? `${n}번째 ` : '');
    editZoneDraft(zone.id, z => ({ ...z, monthly_weekday_rule: rule, monthly_day_rule: null }), `${zone.name}[${zone.grade}] 측정 요일: ${rule ? `매월 ${nthTxt(rule.nth)}${DOW_KR_FULL[dow]}요일` : '요일 규칙 해제'}`);
  }
  // 매월 N일(또는 말일) 규칙 — 요일 규칙과는 함께 쓰지 않는다
  function setZoneMonthDay(zone, day) {
    const rule = day == null ? null : { day };
    editZoneDraft(zone.id, z => ({ ...z, monthly_day_rule: rule, monthly_weekday_rule: rule ? null : z.monthly_weekday_rule }), `${zone.name}[${zone.grade}] 측정일: ${rule ? `매월 ${day === 'last' ? '말일' : `${day}일`}` : '날짜 규칙 해제'}`);
  }

  // 연·월 선택 창(제목의 연·월을 누르면 열림) — 값은 창에서 보고 있는 연도
  const [ymPick, setYmPick] = useState(null);
  function pickYearMonth(y, m) {
    if (y !== year) { setYear(y); onYearChange?.(y); }
    setMonth(m);
    setYmPick(null);
  }
  function prevMonth() {
    if (month === 1) { const y = year - 1; setYear(y); onYearChange?.(y); setMonth(12); }
    else setMonth(m => m - 1);
  }
  function nextMonth() {
    if (month === 12) { const y = year + 1; setYear(y); onYearChange?.(y); setMonth(1); }
    else setMonth(m => m + 1);
  }

  navRef.current = { prevMonth, nextMonth };
  function clearFlip() { if (flipTimerRef.current) { clearTimeout(flipTimerRef.current); flipTimerRef.current = null; } }
  function armFlip(dir) {
    clearFlip();
    if (!chipDraggingRef.current) return;
    flipTimerRef.current = setTimeout(() => {
      if (dir > 0) navRef.current.nextMonth(); else navRef.current.prevMonth();
      armFlip(dir); // 계속 올려두면 한 달씩 더 넘어간다
    }, 700);
  }
  function endChipDrag() { chipDraggingRef.current = false; setChipDragging(false); clearFlip(); }
  useEffect(() => {
    // 끌던 칩이 달 전환으로 사라지면 dragend가 오지 않을 수 있어, 놓기·마우스 이동으로도 정리한다.
    const done = () => endChipDrag();
    window.addEventListener('dragend', done);
    window.addEventListener('drop', done);
    window.addEventListener('mousemove', done);
    return () => { window.removeEventListener('dragend', done); window.removeEventListener('drop', done); window.removeEventListener('mousemove', done); clearFlip(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Calibration events by date string — 연도별 교정내역이 있으면 최신 내역(effectiveCalib)
  // 기준으로 표시해, 상단 필드만 예전 값으로 남아있는 항목도 항상 최신 차기교정일로 뜨게 한다.
  const calibByDate = {};
  calibration.forEach(c => {
    const eff = effectiveCalib(c);
    if (!eff.next_calib_date || eff.next_calib_date === '미사용') return;
    try {
      const key = eff.next_calib_date.slice(0, 10);
      if (!calibByDate[key]) calibByDate[key] = [];
      calibByDate[key].push({ ...c, ...eff });
    } catch {}
  });

  // 일정관리(순서/그룹 관리)와 동일한 정렬 기준으로 구역별 순위 계산
  // - 구역명 그룹 단위로 묶고, 그룹은 최소 sort_order(동률이면 이름), 그룹 내는 등급 우선순위
  const zoneOrderRank = useMemo(() => buildZoneOrderRank(zones), [zones]);

  // Schedule events by date string (all dates, no month filter)
  // 용수 구역은 '용수모니터링 일정' 메뉴로 옮겨졌으므로 이 달력의 일정·진행률에서는 뺀다
  const scheduleByDate = useMemo(() => buildScheduleByDate(zones.filter(z => !isWaterZone(z)), scheduleAvoid, zoneOrderRank, groups), [zones, scheduleAvoid, scheduleConfig, zoneOrderRank, groups]);
  // 휴일·주말 때문에 새로 고른 날짜는 바로 구역에 고정한다(auto_shift). 그래야 다른 일정을 손으로 옮겨도
  // 이 날짜들이 다시 섞이지 않는다. 다시 고르는 때: 일정 최적화, 새 구역·시작일·요일 규칙 변경, 고정한 날이 휴일이 된 경우.
  //  - 저장 안 한 초안이 없으면 바로 저장(관리자)하고 '마지막 저장 상태'에도 반영해 변경으로 치지 않는다.
  //  - 초안이 있으면 초안에 넣어 두고 "일정 저장하기" 때 함께 저장된다.
  useEffect(() => {
    if (!zones.length) return;
    const add = collectNewAutoShift(scheduleByDate);
    const next = applyAutoShift(zones, add);
    if (next === zones) return;
    const t = setTimeout(() => {
      setZones(next);
      const snap = savedSnapshotRef.current;
      if (changeLog.length === 0 && snap) {
        const byId = new Map(next.map(z => [z.id, z]));
        savedSnapshotRef.current = { ...snap, zones: snap.zones.map(z => (add[z.id] ? byId.get(z.id) || z : z)) };
        if (adminUnlocked) setZonesAutoShift(next.filter(z => add[z.id]).map(z => ({ id: z.id, auto_shift: z.auto_shift }))).catch(() => {});
      }
    }, 0);
    return () => clearTimeout(t);
  }, [scheduleByDate]); // eslint-disable-line react-hooks/exhaustive-deps

  // 특정 구역/회차가 (이동 전) 현재 어느 날짜에 배치돼 있는지 조회 — 변경 알람에 "이전 날짜"를 표시하기 위함
  function currentDateOf(zoneId, num) {
    for (const [ds, arr] of Object.entries(scheduleByDate)) {
      if (arr.some(ev => String(ev.zone.id) === String(zoneId) && ev.measurement.num === num)) return ds;
    }
    return null;
  }

  // 표로보기: 이번 달 측정 일정을 날짜순 목록으로
  const monthTableRows = useMemo(() => {
    const prefix = `${year}-${String(month).padStart(2, '0')}-`;
    const rows = [];
    Object.entries(scheduleByDate).forEach(([ds, arr]) => {
      if (!ds.startsWith(prefix)) return;
      arr.forEach(({ zone, measurement }) => rows.push({ ds, zone, measurement }));
    });
    rows.sort((a, b) => a.ds.localeCompare(b.ds)
      || (zoneOrderRank[a.zone.id] ?? 1e9) - (zoneOrderRank[b.zone.id] ?? 1e9));
    return rows;
  }, [scheduleByDate, year, month, zoneOrderRank]);

  // 모니터링 현황(팝업·상단 칩) 전용 목록 — 이번 달에 측정일이 잡힌 회차 + 측정일은 다른
  // 달이지만 이번 달이 그 측정의 허용 기간(분기·반기·년 창) 안에 들어가는 회차까지 포함한다.
  // 분기 측정은 그 분기 3개월 어느 달에 해도 되므로, 측정일이 다른 달에 있어도 이번 달
  // 현황에서 빠지면 누락처럼 보인다. 완료 여부는 회차 단위라, 어느 달에 측정했든 그 분기의
  // 모든 달에서 완료로 보인다. 표 보기·엑셀 내보내기는 중복 집계를 피하려고 monthTableRows를 그대로 쓴다.
  const monitorRows = useMemo(() => buildMonitorRows(scheduleByDate, zoneOrderRank, year, month), [scheduleByDate, year, month, zoneOrderRank]);

  // 로그인한 사람 본인 이름 — 담당자 배정과 대조해 "내 일정"을 가려낸다.
  const myName = currentMember?.username || '';
  const isMine = useCallback(
    (zoneId, num) => !!myName && [`${zoneId}_${num}`, `${zoneId}_${num}:micro`, `${zoneId}_${num}:particle`].some(k => assignees[k] === myName),
    [myName, assignees],
  );

  // 담당자 표시 — 균/부유입자를 따로 배정했으면 "균 A · 입자 B", 같은 사람이면 이름 하나만
  const assigneeLabel = (zoneId, num) => {
    const k = `${zoneId}_${num}`;
    const base = assignees[k], mi = assignees[`${k}:micro`], pa = assignees[`${k}:particle`];
    const parts = mi && pa && mi === pa ? [mi] : [mi && `균 ${mi}`, pa && `입자 ${pa}`].filter(Boolean);
    return [base, ...parts].filter(Boolean).join(' · ');
  };
  // 완료 창을 열 때: 입력칸을 기록된 소요시간으로 채운다
  function openCompletion(info) {
    const rec = compParts[`${info.zoneId}_${info.num}`] || [];
    setCompMinutes(Object.fromEntries(rec.filter(r => r.minutes).map(r => [r.part, String(r.minutes)])));
    setCompError('');
    setCompletionPrompt(info);
  }

  // 이번 달 내 담당 건수 요약 (완료/남음)
  const myMonthStats = useMemo(() => {
    let total = 0, done = 0;
    monthTableRows.forEach(({ zone, measurement }) => {
      if (!isMine(zone.id, measurement.num)) return;
      total++;
      if (completions.has(`${zone.id}_${measurement.num}`)) done++;
    });
    return { total, done, left: total - done };
  }, [monthTableRows, isMine, completions]);

  // "내 담당만" 필터가 켜져 있으면 표/달력 모두 본인 배정분만 남긴다.
  const visibleTableRows = useMemo(
    () => (onlyMine && myName ? monthTableRows.filter(r => isMine(r.zone.id, r.measurement.num)) : monthTableRows),
    [monthTableRows, onlyMine, myName, isMine],
  );
  const visibleScheduleByDate = useMemo(() => {
    if (!onlyMine || !myName) return scheduleByDate;
    const out = {};
    Object.entries(scheduleByDate).forEach(([ds, arr]) => {
      const kept = arr.filter(({ zone, measurement }) => isMine(zone.id, measurement.num));
      if (kept.length) out[ds] = kept;
    });
    return out;
  }, [scheduleByDate, onlyMine, myName, isMine]);

  // 엑셀(CSV)로 내보내기 — 이번 달 표 보기와 동일한 컬럼 구성
  function handleExportExcel() {
    const DOW = ['일', '월', '화', '수', '목', '금', '토'];
    const columns = [
      { label: '날짜', width: 12 }, { label: '요일', width: 6 }, { label: '일정명', width: 26 }, { label: '구분', width: 10 }, { label: '회차', width: 8 },
      { label: '부유균', width: 9 }, { label: '낙하균', width: 9 }, { label: '표면균', width: 9 }, { label: '부유입자', width: 9 },
      { label: '질소', width: 8 }, { label: '압축', width: 8 }, { label: '완료여부', width: 10 },
    ];
    const rows = monthTableRows.map(({ ds, zone, measurement }) => {
      const d = new Date(ds + 'T00:00:00');
      const done = completions.has(`${zone.id}_${measurement.num}`);
      return [
        // 일정명 / 구분(P1·P2·P3·유지관리) 열을 나누고, 회차는 "현재/전체"(예: 1/12)로 표기한다.
        // 회차는 문자열이라 엑셀이 날짜로 바꾸지 않는다.
        ds, DOW[d.getDay()], zone.name, zone.grade, `${measurement.num}/${totalCount(zone) || measurement.num}`,
        ptValue(zone, 'float') || '', ptValue(zone, 'fall') || '', ptValue(zone, 'surface') || '', ptValue(zone, 'particle') || '',
        ptValue(zone, 'nitro') || '', ptValue(zone, 'comp') || '',
        done ? '완료' : '예정',
      ];
    });
    const filename = `모니터링일정_${year}${String(month).padStart(2, '0')}.xlsx`;
    // "표 스타일 보통 16"(TableStyleMedium16) 서식이 적용된 엑셀 표로 내보낸다.
    exportScheduleExcelTable({
      defaultName: filename,
      sheetName: `${year}년 ${month}월`,
      tableStyle: 'TableStyleMedium16',
      columns, rows,
    }).then(r => {
      if (r?.ok) showSuccess(`엑셀 파일로 내보냈습니다: ${r.filePath}`);
      else if (!r?.canceled) showError('내보내기 실패: ' + (r?.error || ''));
    });
  }

  // 인쇄 — 현재 보고 있는 화면(달력보기/표보기) 그대로 가로 한 페이지에 인쇄한다.
  // 달력/표 카드만 body 최상단에 복제해두고 원본 앱(#root)은 인쇄 시 숨겨,
  // 안 보이는 사이드바 등이 빈 페이지를 만들지 않게 한다(2장 출력 방지).
  // Windows 인쇄 대화상자가 가로 방향을 무시하는 문제 때문에, Electron에서는
  // 가로·배경색이 확정된 A4 PDF로 만들어 기본 뷰어로 연다(항상 가로 출력).
  // 인쇄 레이아웃(고정 폭·셀 클리핑)은 index.css의 @media print에서 처리.
  async function handlePrint() {
    const src = printAreaRef.current;
    if (!src) { window.print(); return; }
    const portal = document.createElement('div');
    portal.className = 'print-portal';
    const clone = src.cloneNode(true);
    clone.style.transform = 'none';
    clone.classList.remove('hide-done-marks', 'narrow-weekend-sun', 'narrow-weekend-mon'); // 화면 전용 표시 설정은 인쇄 복제본에서 뗀다(인쇄 설정을 따름)
    portal.appendChild(clone);
    document.body.appendChild(portal);
    document.body.classList.add('is-printing');

    // 표로보기는 세로(portrait)로, 여러 페이지에 걸쳐 자연스럽게 흐르도록 인쇄한다.
    // 달력보기는 한 페이지에 맞춰야 해서 계속 가로(landscape) + 고정 높이를 쓴다.
    // @page는 선택자로 조건부 지정이 안 되므로, 별도 <style>을 끼워 넣어
    // index.css의 기본 규칙을 상황에 맞게 덮어쓴다.
    const isTable = viewMode === 'table';
    const toggleCss = printToggleCss('.print-portal', { showGrade: printShowGrade, showRound: printShowRound, showOt: printShowOt, showLegend: printShowLegend, showDone: printShowDone });
    const styleEl = document.createElement('style');
    document.head.appendChild(styleEl);
    // 수동 배율 — 표는 zoom으로 전체를 비례 확대/축소(표는 여러 페이지로 자연스럽게
    // 흐르므로 박스 크기 개념이 없음). 달력은 전체를 A4 기준으로 고정하고 글씨·버튼·
    // 셀 비율 세 가지를 각각 적용한다(manualCalendarCss).
    const manualZoom = printScaleMode === 'manual' ? printZoomPercent : null;

    if (isTable) {
      styleEl.textContent = `
        @page { size: A4 portrait; margin: 12mm; }
        ${toggleCss}
        .print-portal .print-area {
          height: auto !important;
          max-height: none !important;
          overflow: visible !important;
          ${manualZoom ? `zoom: ${manualZoom}% !important;` : ''}
        }
      `;
    } else if (manualZoom) {
      styleEl.textContent = manualCalendarCss('.print-portal', { font: printScalePercent, button: printButtonPercent, cell: printCellPercent, height: printHeightPercent, rows: weekChipCounts(clone), weekStart }) + toggleCss;
    } else {
      // 미리 계산한 공식은 실제 렌더링 여백과 어긋나 잘리거나(부족) 반대로 다른
      // 주까지 불필요하게 작아질 수 있어(과함) 믿을 수 없다 — 화면 밖에 실제로
      // 그려보고 각 날짜 셀이 넘치는지 직접 측정해, 넘치지 않을 때까지 글씨를
      // 8px에서 0.5px씩 줄인다. index.css의 .print-portal 레이아웃 규칙은
      // @media print에 갇혀있지 않아 이 측정 중에도 그대로 적용된다.
      // 폭도 실제 인쇄 폭(A4 가로, 3mm 여백)에 맞춰야 줄바꿈·말줄임(…) 여부가
      // 실제 인쇄 결과와 같게 측정된다.
      portal.style.cssText = 'display: block; position: fixed; left: -10000px; top: 0; width: 1100px;';
      await new Promise(r => requestAnimationFrame(() => r()));
      const cells = clone.querySelectorAll('.cal-day');
      let fontPx = 8;
      for (; fontPx >= 4; fontPx -= 0.5) {
        const dotPx = Math.max(8, Math.round(fontPx * 1.6));
        styleEl.textContent = `
          .print-portal .cal-day,
          .print-portal .cal-day * {
            font-size: ${fontPx}px !important;
            line-height: 1.12 !important;
          }
          .print-portal .cal-day .rounded-full {
            width: ${dotPx}px !important;
            height: ${dotPx}px !important;
          }
          ${toggleCss}
        `;
        // eslint-disable-next-line no-await-in-loop
        await new Promise(r => requestAnimationFrame(() => r()));
        const overflowing = Array.from(cells).some(cell => cell.scrollHeight > cell.clientHeight + 1);
        if (!overflowing) break;
      }
      portal.style.cssText = ''; // 측정용 강제 표시 해제 — 실제 인쇄는 @media print가 담당
    }

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      document.body.classList.remove('is-printing');
      portal.remove();
      styleEl?.remove();
      window.removeEventListener('afterprint', cleanup);
    };
    if (window.electronAPI) {
      // 렌더 안정화를 위해 한 프레임 뒤 PDF 생성
      await new Promise(r => requestAnimationFrame(() => r()));
      try {
        const res = await printDoc({ landscape: !isTable, pageSize: 'A4' });
        if (res && res.ok) showSuccess(isTable ? '세로 PDF로 열었습니다. 뷰어에서 인쇄(Ctrl+P)하세요.' : '가로 PDF로 열었습니다. 뷰어에서 인쇄(Ctrl+P)하면 가로로 출력됩니다.');
        else showError('인쇄 준비 실패: ' + (res?.error || ''));
      } catch (e) { showError('인쇄 준비 실패: ' + e.message); }
      cleanup();
    } else {
      window.addEventListener('afterprint', cleanup);
      try { window.print(); } finally { setTimeout(cleanup, 3000); }
    }
  }

  const tempByDate = useMemo(() => {
    const map = {};
    tempSchedules.forEach(t => {
      if (!map[t.date]) map[t.date] = [];
      map[t.date].push(t);
    });
    return map;
  }, [tempSchedules]);

  // Group zones by (category, name) for settings drawer
  const zoneGroups = useMemo(() => {
    const groupMap = {};
    zones.forEach(zone => {
      const key = `${zone.category}|||${zone.name}`;
      if (!groupMap[key]) groupMap[key] = { name: zone.name, category: zone.category, zones: [] };
      groupMap[key].zones.push(zone);
    });
    Object.values(groupMap).forEach(g => {
      g.zones.sort((a, b) => (GRADE_PRIORITY[b.grade] || 0) - (GRADE_PRIORITY[a.grade] || 0));
    });
    return Object.values(groupMap);
  }, [zones]);

  // AHU tasks this month
  const allAhuEntries = Object.entries(annualPlan)
    .filter(([, val]) => val.planned)
    .map(([key, val]) => {
      const parts = key.split('_');
      const taskMonth = parseInt(parts[parts.length - 1]);
      const ahuName = parts.slice(0, -1).join('_');
      return { ahuName, month: taskMonth, done: val.done };
    });
  const ahuTasksWithNth = allAhuEntries.map(t => ({
    ...t,
    nth: allAhuEntries.filter(e => e.ahuName === t.ahuName && e.month <= t.month).length,
  }));
  const ahuTasks = ahuTasksWithNth.sort((a, b) => {
    const aOff = a.month >= month ? a.month - month : a.month + 12 - month;
    const bOff = b.month >= month ? b.month - month : b.month + 12 - month;
    return aOff - bOff || a.ahuName.localeCompare(b.ahuName);
  });
  const currentMonthAhuTasks = ahuTasks.filter(t => t.month === month);

  const curMonthPrefix = `${year}-${String(month).padStart(2, '0')}-`;
  const totalMonthSchedule = Object.entries(scheduleByDate)
    .filter(([k]) => k.startsWith(curMonthPrefix))
    .reduce((sum, [, arr]) => sum + arr.length, 0);
  // 이번 달 교정 예정 목록 — 상단 "교정 예정일" 카드를 누르면 팝업으로 보여준다.
  const calibMonthItems = Object.entries(calibByDate)
    .filter(([k]) => k.startsWith(curMonthPrefix))
    .flatMap(([date, items]) => items.map(c => ({ ...c, _date: date })))
    .sort((a, b) => a._date.localeCompare(b._date));
  const calibThisMonthCount = calibMonthItems.length;

  // 모니터링 현황 패널: 이번 달 측정 일정(회차 단위)을 완료/예정으로 나눠 탭으로 보여준다.
  // 분기·반기·년 창으로 다른 달에서 넘어온 회차(carried)는 목록에는 보이지만 이번 달 일정 건수·진행률에는 세지 않는다.
  // 측정 포인트 집계 — pre로 시작하는 날짜(예: '2026-12-' 한 달, '2026-' 한 해)의 종류별 합계와 측정한 날 수.
  // 달력 칸의 포인트 칩과 같은 기준: 부유균·낙하균·표면균·부유입자, 질소·압축공기는 대분류별 통합 값, 임시일정 포함.
  // 예상 소요시간 기준(분) — 이 PC에 기억. 일정 하나 = 이동 move + 포인트별 측정시간 합 + (포인트 수 − 1) × inner
  //   포인트 수는 측정시간이 0보다 큰 종류의 포인트만 센다(정하지 않은 종류는 0분 → 시간 계산에서 빠짐)
  const PT_TIME_DEFAULT = { move: 30, inner: 10, p: 1, f: 5, l: 1, s: 1, '질소가스': 30, '압축공기': 30 };
  const [ptTime, setPtTime] = useState(() => { try { return { ...PT_TIME_DEFAULT, ...(JSON.parse(localStorage.getItem('em-pt-time')) || {}) }; } catch { return { ...PT_TIME_DEFAULT }; } });
  const [ptTimeEdit, setPtTimeEdit] = useState(false);
  function savePtTime(next) { setPtTime(next); try { localStorage.setItem('em-pt-time', JSON.stringify(next)); } catch { /* 이번 화면에만 적용 */ } }
  // 일정 하나(구역의 한 회차·임시일정 하나)의 예상 소요시간(분). counts: { p, f, l, s, '질소가스', ... }
  function scheduleMinutes(counts) {
    let pts = 0, measure = 0;
    Object.entries(counts).forEach(([k, n]) => { const t = Number(ptTime[k]) || 0; if (n > 0 && t > 0) { pts += n; measure += n * t; } });
    if (pts === 0) return 0;
    return (Number(ptTime.move) || 0) + measure + (pts - 1) * (Number(ptTime.inner) || 0);
  }
  const fmtMin = (m) => { const h = Math.floor(m / 60), r = Math.round(m % 60); return h ? `${h.toLocaleString()}시간${r ? ` ${r}분` : ''}` : `${r}분`; };

  function pointStats(pre) {
    const v = { p: 0, f: 0, l: 0, s: 0 }, d = { p: new Set(), f: new Set(), l: new Set(), s: new Set() }, comb = {}, combD = {};
    const all = new Set();
    let minutes = 0;
    const addStd = (ds, o) => {
      [['f', o.points_float], ['l', o.points_fall], ['s', o.points_surface], ['p', o.points_particle]].forEach(([k, n]) => { if (n > 0) { v[k] += n; d[k].add(ds); all.add(ds); } });
      minutes += scheduleMinutes({ f: o.points_float || 0, l: o.points_fall || 0, s: o.points_surface || 0, p: o.points_particle || 0 });
    };
    Object.entries(scheduleByDate).forEach(([ds, arr]) => {
      if (!ds.startsWith(pre)) return;
      arr.forEach(({ zone }) => {
        if (isCombinedCat(zone.category, scheduleConfig)) {
          const major = getMajorCat(zone.category, scheduleConfig), n = zone.points_float || 0;
          if (n > 0) { comb[major] = (comb[major] || 0) + n; (combD[major] = combD[major] || new Set()).add(ds); all.add(ds); minutes += scheduleMinutes({ [major]: n }); }
        } else addStd(ds, zone);
      });
    });
    Object.entries(tempByDate).forEach(([ds, arr]) => { if (ds.startsWith(pre)) (arr || []).forEach(e => addStd(ds, e)); });
    const majorName = { '질소가스': '질소', '압축공기': '압축공기', '용수': '용수' };
    const majorDot = { '질소가스': 'bg-purple-500', '압축공기': 'bg-yellow-500', '용수': 'bg-teal-500' };
    const rows = [
      { k: 'p', name: '부유입자', dot: 'bg-pink-500' }, { k: 'f', name: '부유균', dot: 'bg-blue-500' },
      { k: 'l', name: '낙하균', dot: 'bg-orange-500' }, { k: 's', name: '표면균', dot: 'bg-green-500' },
    ].map(r => ({ ...r, v: v[r.k], days: d[r.k].size }))
      .concat(Object.keys(comb).sort().map(m => ({ k: m, name: majorName[m] || m, dot: majorDot[m] || 'bg-gray-400', v: comb[m], days: combD[m].size })));
    return { rows, total: rows.reduce((a, r) => a + r.v, 0), totalDays: all.size, minutes };
  }
  const countedRows = monitorRows.filter(r => !r.carried);
  const startCount = countedRows.filter(r => r.measurement.isFirst).length; // 이번 달에 시작하는(첫 측정) 일정
  const endCount = countedRows.filter(r => r.measurement.isLast).length; // 이번 달에 끝나는(마지막 측정) 일정
  const monthDoneRows = countedRows.filter(r => completions.has(`${r.zone.id}_${r.measurement.num}`));
  const monthPendingRows = countedRows.filter(r => !completions.has(`${r.zone.id}_${r.measurement.num}`));
  const monCompleteRate = countedRows.length ? Math.round(monthDoneRows.length / countedRows.length * 100) : 0;

  // 구역별로 묶어서 보여준다 — 같은 구역이 이번 달에 여러 번 측정되면(측정주기가
  // 짧은 구역) 이번 달 기준 순번/총회차를 "1/2"처럼 표시한다(전체 일정의 회차
  // 번호가 아니라 이번 달 안에서의 순번).
  const monthZoneGroups = useMemo(() => {
    const byZone = new Map();
    monitorRows.forEach(r => {
      if (!byZone.has(r.zone.id)) byZone.set(r.zone.id, { zone: r.zone, occurrences: [] });
      byZone.get(r.zone.id).occurrences.push(r);
    });
    const groups = [...byZone.values()].map(g => {
      const sorted = [...g.occurrences].sort((a, b) => a.ds.localeCompare(b.ds));
      return { zone: g.zone, occurrences: sorted.map((occ, i) => ({ ...occ, monthIdx: i + 1, monthTotal: sorted.length })) };
    });
    groups.sort((a, b) => (zoneOrderRank[a.zone.id] ?? 1e9) - (zoneOrderRank[b.zone.id] ?? 1e9) || a.zone.name.localeCompare(b.zone.name));
    return groups;
  }, [monitorRows, zoneOrderRank]);

  // 탭(전체/측정완료/예정)에 맞춰 각 구역의 회차만 걸러내고, 걸러진 회차가 하나도
  // 없는 구역은 목록에서 뺀다.
  const monTabZoneGroups = monthZoneGroups
    .map(g => ({
      zone: g.zone,
      occurrences: g.occurrences.filter(occ => {
        const isDone = completions.has(`${g.zone.id}_${occ.measurement.num}`);
        if (monTab === 'done') return isDone;
        if (monTab === 'pending') return !isDone;
        return true;
      }),
    }))
    .filter(g => g.occurrences.length > 0);

  const grid = buildGrid(year, month, weekStart);
  const dowOrder = weekStart === 'sun' ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 0];
  const isCurrentMonth = today.getFullYear() === year && today.getMonth() + 1 === month;
  const todayDate = today.getDate();

  const selectedCalibEvents = selectedDay ? (calibByDate[selectedDay] || []) : [];
  const selectedScheduleEvents = selectedDay ? (scheduleByDate[selectedDay] || []) : [];
  const selectedTempEvents = selectedDay ? (tempByDate[selectedDay] || []) : [];

  function dDayText(dateStr) {
    try {
      const d = differenceInDays(parseISO(dateStr), today);
      if (d < 0) return `만료 ${Math.abs(d)}일`;
      if (d === 0) return 'D-Day';
      return `D-${d}`;
    } catch { return ''; }
  }

  function pushToast(type, message, durationMs) {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setToasts(prev => [...prev, { id, type, message }]);
    setTimeout(() => setToasts(prev => prev.filter(t => t.id !== id)), durationMs);
  }

  // 오류 알림은 다른 알림에 가려지지 않도록 성공 알림보다 오래(더 눈에 띄게) 유지된다.
  function showError(message) {
    pushToast('error', message, 5000);
  }

  function showSuccess(message) {
    pushToast('success', message, 3000);
  }

  // 측정완료 표시처럼 "일정 저장하기"를 거치지 않는 즉시 변경을 조용히(알림 없이)
  // 다른 PC와 공유한다. 공유 설정(Gist ID + 토큰)이 없으면 아무 것도 하지 않는다.
  async function silentSyncUpload() {
    try {
      const cfg = await syncGetConfig();
      if (cfg?.gistId && cfg?.hasToken) await syncUpload();
    } catch { /* 조용히 무시 — 사이드바 "지금 동기화"에서 재시도 가능 */ }
  }

  function getChipStyle(category, grade) {
    // 소분류는 소속 대분류의 색상을 따른다
    const major = getMajorCat(category, scheduleConfig);
    const cat = chipColors[`cat_${major}`] ?? DEFAULT_CHIP_COLORS[`cat_${major}`] ?? { bg: '#f3f4f6', border: '#e5e7eb' };
    const grd = chipColors[`grade_${grade}`] ?? DEFAULT_CHIP_COLORS[`grade_${grade}`] ?? { text: '#4b5563' };
    return { backgroundColor: cat.bg, borderColor: cat.border, borderWidth: '1px', borderStyle: 'solid', color: grd.text };
  }

  // 단계 버튼(검은 배경) 글씨색 — 단계별 설정 색을 검은 배경에서도 보이도록 흰색과 섞어 밝게 만든다
  function gradeBtnColor(grade) {
    if (grade === '유지관리') return '#ffffff'; // 남색은 검은 배경에서 안 보여 흰색 고정
    const hex = (chipColors[`grade_${grade}`] ?? DEFAULT_CHIP_COLORS[`grade_${grade}`])?.text;
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return '#ffffff';
    const n = parseInt(m[1], 16);
    const mix = (c) => Math.round(c + (255 - c) * 0.55).toString(16).padStart(2, '0');
    return `#${mix((n >> 16) & 255)}${mix((n >> 8) & 255)}${mix(n & 255)}`;
  }

  // 교정 배지 색상 — 만료/7일 이내/이번달 구분 없이 하나의 커스터마이즈 가능한 색으로 통일.
  function getCalibChipStyle() {
    const c = chipColors.calib ?? DEFAULT_CHIP_COLORS.calib;
    return { backgroundColor: c.bg, borderColor: c.border, borderWidth: '1px', borderStyle: 'solid', color: c.text };
  }

  function updateChipColor(key, field, value) {
    setChipColors(prev => {
      const next = { ...prev, [key]: { ...(prev[key] ?? DEFAULT_CHIP_COLORS[key] ?? {}), [field]: value } };
      try { localStorage.setItem('em-chip-colors', JSON.stringify(next)); } catch {}
      return next;
    });
  }

  async function handleOptimize() {
    const caps = {
      surface:  parseInt(optimizeCapacities.surface)  || 0,
      float:    parseInt(optimizeCapacities.float)    || 0,
      fall:     parseInt(optimizeCapacities.fall)     || 0,
      particle: parseInt(optimizeCapacities.particle) || 0,
      combined: parseInt(optimizeCapacities.combined) || 0,
    };
    try { localStorage.setItem('em-daily-capacities', JSON.stringify(optimizeCapacities)); } catch {}
    setOptimizing(true);
    try {
      // ① 이 달에 고정해 둔 휴일 이동 날짜를 풀고, 규칙(같은 그룹 → 한가한 근무일)대로 다시 골라 고정한다
      const pre = `${year}-${String(month).padStart(2, '0')}-`;
      let base = zones.map(z => {
        const d = z.auto_shift?.dates;
        if (!d) return z;
        const kept = Object.fromEntries(Object.entries(d).filter(([, v]) => !String(v).startsWith(pre)));
        return Object.keys(kept).length === Object.keys(d).length ? z : { ...z, auto_shift: { ...z.auto_shift, dates: kept } };
      });
      base = applyAutoShift(base, collectNewAutoShift(buildScheduleByDate(base.filter(z => !isWaterZone(z)), scheduleAvoid, zoneOrderRank, groups)));
      const autoLogs = [];
      base.forEach(z => {
        const before = zones.find(o => o.id === z.id)?.auto_shift?.dates || {};
        Object.entries(z.auto_shift?.dates || {}).forEach(([num, d]) => {
          if (d.startsWith(pre) && before[num] && before[num] !== d) autoLogs.push(`${z.name}[${z.grade}] ${num}회차(휴일 이동): ${before[num]} → ${d}`);
        });
      });
      // ② 그다음 기존 최적화(그룹 → 하루 용량 → 빈 날 채우기)
      const overrides = optimizeMonthSchedule({
        zones: base, tempSchedules, completions, year, month, capacities: caps, holidayMap: scheduleAvoid, namedGroups: groups,
      });
      const zoneIds = Object.keys(overrides);
      if (!zoneIds.length && autoLogs.length) {
        setZones(base);
        autoLogs.forEach(msg => logChange(msg));
        showSuccess(`휴일에 걸린 일정 ${autoLogs.length}건을 다시 배치했습니다. "일정 저장하기"를 눌러야 반영됩니다.`);
        setOptimizePopup(false);
        return;
      }
      if (!zoneIds.length) {
        showSuccess('재배치가 필요한 일정이 없습니다.');
        setOptimizePopup(false);
        return;
      }
      let movedCount = 0;
      const updates = [];
      const moveLogs = [];
      for (const zid of zoneIds) {
        const zone = base.find(z => String(z.id) === String(zid));
        if (!zone) continue;
        Object.entries(overrides[zid]).forEach(([num, toDate]) => {
          const fromDate = currentDateOf(zid, Number(num));
          moveLogs.push(`${zone.name}[${zone.grade}] ${num}회차: ${fromDate || '?'} → ${toDate}`);
        });
        movedCount += Object.keys(overrides[zid]).length;
        const u = { ...zone, schedule_overrides: { ...(zone.schedule_overrides || {}), ...overrides[zid] } };
        updates.push(u);
      }
      setZones(base.map(z => updates.find(u => u.id === z.id) || z));
      [...autoLogs, ...moveLogs].forEach(msg => logChange(msg));
      movedCount += autoLogs.length;
      showSuccess(`${year}년 ${month}월 일정 ${movedCount}건을 재배치했습니다. "일정 저장하기"를 눌러야 반영됩니다.`);
      setOptimizePopup(false);
    } finally {
      setOptimizing(false);
    }
  }

  async function handlePhaseTransition(zoneId, newGrade, newStartDate) {
    const zone = zones.find(z => z.id === zoneId);
    if (!zone || !newStartDate) return;
    // Find existing zone with same name+category+targetGrade
    const existing = zones.find(z =>
      z.name === zone.name && z.category === zone.category && z.grade === newGrade && z.id !== zoneId
    );
    if (existing) {
      // Update start date only
      const updated = { ...existing, schedule_start: newStartDate };
      const saved = await upsertZone(updated);
      setZones(prev => prev.map(z => z.id === saved.id ? saved : z));
    } else {
      // Create new zone row for the target grade
      const newZone = {
        name: zone.name,
        category: zone.category,
        grade: newGrade,
        schedule_start: newStartDate,
        schedule_overrides: {},
        monthly_weekday_rule: null,
      };
      const saved = await upsertZone(newZone);
      setZones(prev => [...prev, saved]);
    }
    setPhasePrompt(null);
  }

  async function handleSetWeekdayRule(zoneId, rule) {
    const zone = zones.find(z => z.id === zoneId);
    if (!zone) return;
    const updated = { ...zone, monthly_weekday_rule: rule };
    await upsertZone(updated);
    setZones(prev => prev.map(z => z.id === zoneId ? updated : z));
  }

  async function handleSaveGroup(group) {
    const saved = await upsertGroup(group);
    setGroups(prev => {
      const idx = prev.findIndex(g => g.id === saved.id);
      return idx >= 0 ? prev.map(g => g.id === saved.id ? saved : g) : [...prev, saved];
    });
    setNewGroupName('');
  }

  async function handleDeleteGroup(id) {
    await deleteGroup(id);
    setGroups(prev => prev.filter(g => g.id !== id));
  }

  async function handleSetZonePoint(zoneId, field, value) {
    const zone = zones.find(z => z.id === zoneId);
    if (!zone) return;
    const updated = { ...zone, [field]: value };
    await upsertZone(updated);
    setZones(prev => prev.map(z => z.id === zoneId ? updated : z));
  }

  async function handleDropOnDay(dateStr, dragData) {
    if (!requireAdmin()) return;
    const zone = zones.find(z => z.id === dragData.zoneId);
    if (!zone) return;

    // 같은 날짜에 다시 내려놓은 경우는 실제 변경이 아니므로 조용히 무시 (저장/알람 없음)
    if (dragData.fromDateStr && dragData.fromDateStr === dateStr) return;

    if (blockedDates.has(dateStr)) {
      showError('일정비우기가 체크되어있습니다');
      return;
    }

    // 각 단계의 '첫 측정'을 옮기면 시작일 자체를 재설정 → 이후 일정 전부가
    // 새 시작일 기준 주기로 재배치된다. (기존 수동 이동은 초기화)
    // 일정관리의 시작일·종료예정일도 자동으로 갱신됨.
    // 첫 측정 번호에 override를 함께 남겨, P2/P3/유지관리처럼 주말이 기본적으로
    // 회피되는 등급도 요청한 날짜(주말 포함)에 그대로 고정되도록 한다.
    // (override가 없으면 자동 배치 로직이 평일로 다시 보정해버려 주말 지정이 무시됨)
    if (dragData.isFirst) {
      const updated = applyDoneRemapDraft(zone, { ...zone, schedule_start: dateStr, schedule_overrides: { [String(dragData.num)]: dateStr } });
      logMoveChange(`start:${zone.id}`, `시작일 변경: ${zone.name}[${zone.grade}]`, zone.schedule_start || '?', dateStr, ' (이후 일정 재배치)');

      // 같은 구역(이름+분류)의 뒤 단계(P2/P3/유지관리)도 새 시작일 기준으로 연쇄 재계산해
      // 간트차트에서 앞뒤 단계 막대가 겹치지 않도록 한다. (측정주기 관리 창의 시작일 변경과 동일 규칙)
      let nextZones = zones.map(z => z.id === zone.id ? updated : z);
      if (['P1', 'P2', 'P3'].includes(updated.grade)) {
        const cascadeItems = computeCascadeSchedules(updated, nextZones, holidays);
        cascadeItems.forEach(({ zoneData }) => {
          if (zoneData.id) {
            const prevZone = nextZones.find(z => z.id === zoneData.id);
            nextZones = nextZones.map(z => z.id === zoneData.id ? zoneData : z);
            logMoveChange(`start:${zoneData.id}`, `시작일 변경: ${zoneData.name}[${zoneData.grade}]`, prevZone?.schedule_start || '?', zoneData.schedule_start, ' (이후 일정 자동 재배치)');
          } else {
            const withId = { ...zoneData, id: crypto.randomUUID() };
            nextZones = [...nextZones, withId];
            logChange(`${withId.name}[${withId.grade}] 일정 자동 생성: ${withId.schedule_start}`);
          }
        });
      }
      setZones(nextZones);
      showSuccess('시작일을 옮기고 이후 일정을 재배치했습니다. "일정 저장하기"를 눌러야 반영됩니다.');
      return;
    }

    if (dateStr < dragData.minDateStr || dateStr > dragData.maxDateStr) {
      const sm = dragData.spanMonths;
      const typeMsg = (dragData.type === 'weekly' || dragData.type === 'biweekly') ? '해당 주간 내'
        : dragData.type === 'monthly'
          ? (sm === 3 ? '해당 분기 내' : sm === 6 ? '해당 반기 내' : sm === 12 ? '해당 연도 내' : sm > 1 ? '해당 기간 내' : '해당 월 내')
          : '동일 날짜';
      showError(`측정주기 오류: ${typeMsg}에서만 일정을 옮길 수 있습니다. (${dragData.minDateStr} ~ ${dragData.maxDateStr})`);
      return;
    }

    // 같은 구역의 현재 측정일(회차→날짜) 맵
    const zoneMeas = {};
    Object.entries(scheduleByDate).forEach(([ds, arr]) => {
      arr.forEach(ev => { if (String(ev.zone.id) === String(zone.id)) zoneMeas[ev.measurement.num] = ds; });
    });
    // 이전 회차보다 앞선(또는 같은) 날짜로는 이동 불가 — 뒤로 밀 수는 있어도 앞 회차를 추월할 순 없다
    const prevDs = zoneMeas[dragData.num - 1];
    if (prevDs && dateStr <= prevDs) { showError('이전 회차보다 앞선 날짜로는 옮길 수 없습니다 (측정 순서 유지).'); return; }

    // 이동 대상이 그룹(폴더)에 속하고, 같은 날 같은 그룹의 다른 일정이 함께 있으면
    // 그룹 전체를 옮길지 물어본다.
    const grp = groups.find(g => (g.zoneIds || []).some(id => String(id) === String(zone.id)));
    if (grp && dragData.fromDateStr && dragData.fromDateStr !== dateStr) {
      const siblings = (scheduleByDate[dragData.fromDateStr] || []).filter(ev =>
        String(ev.zone.id) !== String(zone.id)
        && (grp.zoneIds || []).some(id => String(id) === String(ev.zone.id))
        && !completions.has(`${ev.zone.id}_${ev.measurement.num}`)
      );
      if (siblings.length > 0) {
        setGroupMovePrompt({
          dateStr,
          dragData,
          groupName: grp.name,
          members: siblings.map(ev => {
            const b = getDragBounds(ev.measurement, scheduleAvoid);
            return {
              zoneId: ev.zone.id, num: ev.measurement.num,
              min: format(b.min, 'yyyy-MM-dd'), max: format(b.max, 'yyyy-MM-dd'),
              label: `${ev.zone.name}[${ev.zone.grade}]-${ev.measurement.num}`,
            };
          }),
        });
        return;
      }
    }

    logMoveChange(`move:${zone.id}:${dragData.num}`, `${zone.name}[${zone.grade}] ${dragData.num}회차`, dragData.fromDateStr || '?', dateStr);
    moveMeasurementWithReflow(zone, dragData.num, dateStr);
    showSuccess(`${zone.name}[${zone.grade}] ${dragData.num}회차를 ${dateStr}로 옮겼습니다. "일정 저장하기"를 눌러야 반영됩니다.`);
  }

  // 단일 측정 이동 — 해당 회차를 옮기고, 이후 회차의 수동이동은 초기화해
  // 자동으로 뒤로 밀리게(순서 유지 재계산) 한다. (시작일 옮길 때와 유사)
  // 저장하기 전까지는 로컬 상태만 바뀐다.
  function moveMeasurementWithReflow(zone, num, dateStr) {
    const ov = { ...(zone.schedule_overrides || {}) };
    ov[String(num)] = dateStr;
    Object.keys(ov).forEach(k => { if (Number(k) > num) delete ov[k]; });
    const updated = { ...zone, schedule_overrides: ov };
    setZones(prev => prev.map(z => z.id === zone.id ? updated : z));
  }

  // 여러 측정을 새 날짜로 이동 — 구역별로 override를 합쳐 로컬 상태에 반영(초안).
  // moves: [{ zoneId, num, date }]
  function applyMoves(moves) {
    const byZone = {};
    moves.forEach(mv => { (byZone[mv.zoneId] || (byZone[mv.zoneId] = [])).push(mv); });
    const updates = [];
    Object.entries(byZone).forEach(([zid, mvs]) => {
      const zone = zones.find(z => String(z.id) === String(zid));
      if (!zone) return;
      const ov = { ...(zone.schedule_overrides || {}) };
      mvs.forEach(mv => { ov[String(mv.num)] = mv.date; });
      updates.push({ ...zone, schedule_overrides: ov });
    });
    if (!updates.length) return;
    // 실제로 setZones를 반영하기 전에 이동 전 날짜를 먼저 조회해둔다 (currentDateOf는 이전 zones 기준).
    const fromDates = moves.map(mv => currentDateOf(mv.zoneId, mv.num));
    setZones(prev => prev.map(z => updates.find(u => u.id === z.id) || z));
    moves.forEach((mv, i) => {
      const zone = zones.find(z => String(z.id) === String(mv.zoneId));
      if (zone) logMoveChange(`move:${zone.id}:${mv.num}`, `${zone.name}[${zone.grade}] ${mv.num}회차`, fromDates[i] || '?', mv.date);
    });
  }

  // 그룹 이동 프롬프트 확정 — includeMembers=true면 그룹 구성원까지 함께 이동.
  function confirmGroupMove(includeMembers) {
    const p = groupMovePrompt;
    if (!p) return;
    const moves = [{ zoneId: p.dragData.zoneId, num: p.dragData.num, date: p.dateStr }];
    let skipped = 0;
    if (includeMembers) {
      p.members.forEach(m => {
        if (p.dateStr < m.min || p.dateStr > m.max) { skipped++; return; } // 이동 범위 밖 → 제외
        moves.push({ zoneId: m.zoneId, num: m.num, date: p.dateStr });
      });
    }
    setGroupMovePrompt(null);
    applyMoves(moves);
    const moved = moves.length;
    showSuccess((includeMembers
      ? (skipped > 0 ? `${moved}건 이동 (이동 범위를 벗어난 ${skipped}건은 제외)` : `그룹 일정 ${moved}건을 함께 이동했습니다.`)
      : `${moved}건 이동했습니다.`) + ' "일정 저장하기"를 눌러야 반영됩니다.');
  }

  // 일정비우기 토글: 체크 시 해당일 일정을 모두 다른 날로 옮기고 그 날짜를 차단 (초안)
  function handleToggleBlockDay(dateStr, checked) {
    if (!requireAdmin()) return;
    setBlockedDates(prev => {
      const n = new Set(prev);
      if (checked) n.add(dateStr); else n.delete(dateStr);
      return n;
    });
    if (checked) {
      // 해당일에 override로 고정된 측정을 해제 → scheduleAvoid에 의해 자동으로 다른 날로 재배치
      const updates = [];
      const unpinnedLogs = [];
      zones.forEach(zone => {
        const ov = zone.schedule_overrides;
        if (!ov) return;
        const pinned = Object.entries(ov).filter(([, v]) => v === dateStr);
        if (!pinned.length) return;
        const nextOv = { ...ov };
        pinned.forEach(([k]) => {
          delete nextOv[k];
          unpinnedLogs.push(`${zone.name}[${zone.grade}] ${k}회차: ${dateStr} → 자동 재배치`);
        });
        updates.push({ ...zone, schedule_overrides: nextOv });
      });
      if (updates.length) {
        setZones(prev => prev.map(z => {
          const u = updates.find(x => x.id === z.id);
          return u || z;
        }));
      }
      unpinnedLogs.forEach(msg => logChange(msg));
    }
    logChange(`${dateStr} 일정비우기 ${checked ? '설정' : '해제'}`);
    showSuccess(`일정비우기를 ${checked ? '설정' : '해제'}했습니다. "일정 저장하기"를 눌러야 반영됩니다.`);
  }

  // 임시일정 이름 수정 (초안 — 저장하기 전까지는 로컬 상태만 변경)
  function renameTempSchedule(t, newName) {
    const name = newName.trim();
    setEditingTempId(null);
    if (!name || name === t.name) return;
    if (!requireAdmin()) return;
    setTempSchedules(prev => prev.map(x => x.id === t.id ? { ...x, name } : x));
    logChange(`임시일정 이름 변경: ${t.name} → ${name}`);
    showSuccess('임시 일정 이름을 변경했습니다. "일정 저장하기"를 눌러야 반영됩니다.');
  }

  // 모니터링 현황에서 구역명 더블클릭으로 수정 — 같은 구역명(그룹)에 속한 모든
  // 등급(P1/P2/P3/유지관리)의 zone.name을 함께 변경한다(순서/그룹 관리의 구역명
  // 수정과 동일한 기준). 일정 초안과 달리 "저장하기"를 거치지 않는 변경이라
  // 바로 저장하고, 조용히(알림 없이) 공유 동기화한다.
  async function renameZoneGroup(zone, newName) {
    const name = newName.trim();
    setEditingZoneNameId(null);
    if (!name || name === zone.name) return;
    if (!requireAdmin()) return;
    const siblings = zones.filter(z => z.category === zone.category && z.name === zone.name);
    try {
      const updated = await Promise.all(siblings.map(z => upsertZone({ ...z, name })));
      setZones(prev => prev.map(z => updated.find(u => u.id === z.id) || z));
      window.electronAPI?.notifyDataChanged?.();
      silentSyncUpload();
      showSuccess(`구역명을 "${zone.name}" → "${name}"으로 변경했습니다.`);
    } catch (e) {
      showError('구역명 변경 실패: ' + e.message);
    }
  }

  // 임시일정 날짜 옮기기 — 달력 칸이나 오른쪽 목록에서 끌어다 놓는다(초안 — "일정 저장하기"를 눌러야 반영)
  // 임시일정은 측정주기가 없으므로 어느 날짜로든 옮길 수 있고, 일정비우기로 지정한 날만 막는다.
  // 두 날짜의 일정 교체 — 선택한 날(a)의 일정은 b로, b의 일정은 a로 옮긴다(초안, "일정 저장하기"로 반영).
  // 옮길 수 없는 것(완료, 측정주기 범위 밖, 같은 구역의 앞뒤 회차 순서가 뒤바뀌는 경우, 같은 구역이 두 날 모두 있는 경우)은 제자리에 둔다.
  function swapDays(a, b) {
    if (!requireAdmin() || !a || !b || a === b) return;
    if (blockedDates.has(a) || blockedDates.has(b)) { showError('일정비우기가 체크된 날과는 교체할 수 없습니다.'); return; }
    const zoneMeas = {};
    Object.entries(scheduleByDate).forEach(([ds, arr]) => arr.forEach(ev => { (zoneMeas[ev.zone.id] || (zoneMeas[ev.zone.id] = {}))[ev.measurement.num] = ds; }));
    const moves = [], skipped = [];
    const plan = (from, to) => (scheduleByDate[from] || []).forEach(({ zone, measurement: m }) => {
      const label = `${zone.name}[${zone.grade}] ${m.num}회차`;
      if (completions.has(`${zone.id}_${m.num}`)) { skipped.push(`${label} — 완료됨`); return; }
      const zm = zoneMeas[zone.id] || {};
      if (Object.values(zm).includes(to)) { skipped.push(`${label} — 같은 구역이 두 날 모두 있음`); return; }
      const bd = getDragBounds(m, scheduleAvoid);
      if (to < format(bd.min, 'yyyy-MM-dd') || to > format(bd.max, 'yyyy-MM-dd')) { skipped.push(`${label} — 측정주기 범위 밖`); return; }
      const prev = zm[m.num - 1], next = zm[m.num + 1];
      if ((prev && to <= prev) || (next && to >= next)) { skipped.push(`${label} — 앞뒤 회차 순서`); return; }
      moves.push({ zoneId: zone.id, num: m.num, date: to });
    });
    plan(a, b); plan(b, a);
    const tempMoves = tempSchedules.filter(t => !t.done && (t.date === a || t.date === b)).map(t => ({ id: t.id, name: t.name, from: t.date, to: t.date === a ? b : a }));
    if (!moves.length && !tempMoves.length) { showError(skipped.length ? `교체할 수 있는 일정이 없습니다: ${skipped.slice(0, 5).join(', ')}` : '두 날짜 모두 옮길 일정이 없습니다.'); return; }
    if (moves.length) applyMoves(moves);
    if (tempMoves.length) {
      setTempSchedules(prev => prev.map(t => { const mv = tempMoves.find(x => x.id === t.id); return mv ? { ...t, date: mv.to } : t; }));
      tempMoves.forEach(mv => logChange(`임시일정 이동: ${mv.name} (${mv.from} → ${mv.to})`));
    }
    const n = moves.length + tempMoves.length;
    showSuccess(`${a.slice(5).replace('-', '/')} ↔ ${b.slice(5).replace('-', '/')} 일정 ${n}건을 교체했습니다.${skipped.length ? ` (옮길 수 없는 ${skipped.length}건은 제자리: ${skipped.slice(0, 3).join(', ')}${skipped.length > 3 ? ' 외' : ''})` : ''} "일정 저장하기"를 눌러야 반영됩니다.`);
  }

  function moveTempSchedule(tempId, toDate) {
    if (!requireAdmin()) return;
    const t = tempSchedules.find(x => String(x.id) === String(tempId));
    if (!t || t.date === toDate) return;
    if (t.done) { showError('완료된 임시 일정은 옮길 수 없습니다.'); return; }
    if (blockedDates.has(toDate)) { showError('일정비우기가 체크되어있습니다'); return; }
    setTempSchedules(prev => prev.map(x => (x.id === t.id ? { ...x, date: toDate } : x)));
    logChange(`임시일정 이동: ${t.name} (${t.date} → ${toDate})`);
    showSuccess(`임시 일정 "${t.name}"을(를) ${toDate}로 옮겼습니다. "일정 저장하기"를 눌러야 반영됩니다.`);
  }
  const tempDragProps = (t, fromDateStr) => (adminUnlocked && !t.done ? {
    draggable: true,
    onDragStart: (e) => {
      e.stopPropagation(); setHoverTip(null);
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', JSON.stringify({ tempId: t.id, fromDateStr }));
    },
    onDragEnd: () => setDragOverDay(null),
  } : {});

  // 임시일정 완료 처리 토글 (초안 — 저장하기 전까지는 로컬 상태만 변경, 나머지 임시일정
  // 수정과 동일한 방식)
  function toggleTempDone(t) {
    if (!requireAdmin()) return;
    const done = !t.done;
    setTempSchedules(prev => prev.map(x => x.id === t.id ? { ...x, done } : x));
    logChange(`임시일정 ${done ? '완료 처리' : '완료 취소'}: ${t.name} (${t.date})`);
    showSuccess(`임시 일정을 ${done ? '완료 처리' : '완료 취소'}했습니다. "일정 저장하기"를 눌러야 반영됩니다.`);
  }

  // 임시일정 삭제 확인 후 실행
  function confirmDeleteTemp() {
    const t = deleteTempPrompt;
    setDeleteTempPrompt(null);
    if (!t) return;
    // 이미 저장된 임시일정이면 삭제를 "저장하기" 때까지 예약, 초안(_draftNew)이면 바로 제거
    if (!t._draftNew) pendingTempDeletesRef.current = [...pendingTempDeletesRef.current, t.id];
    setTempSchedules(prev => prev.filter(x => x.id !== t.id));
    logChange(`임시일정 삭제: ${t.name} (${t.date})`);
    showSuccess('임시 일정을 삭제 예약했습니다. "일정 저장하기"를 눌러야 반영됩니다.');
  }

  // 되돌리기 — 마지막 저장 시점 상태로 전체 복원 (측정일 이동/시작일 변경/일정비우기/임시일정/최적화 초안 전체 취소)
  function handleRevertDraft() {
    fetchCompletions().then(comps => setCompletions(new Set((comps || []).map(c => `${c.zoneId}_${c.num}`)))).catch(() => {}); // 초안에서 옮긴 완료 표시도 되돌림
    if (!requireAdmin()) return;
    const snap = savedSnapshotRef.current;
    if (!snap) return;
    setZones(snap.zones);
    setBlockedDates(new Set(snap.blockedDates));
    setTempSchedules(snap.tempSchedules);
    pendingTempDeletesRef.current = [];
    setChangeLog([]);
    showSuccess('마지막 저장 상태로 되돌렸습니다.');
  }

  // 일정 저장하기 — 초안(zones/blockedDates/tempSchedules)을 실제로 저장하고,
  // 저장된 변경 내역을 요약 팝업으로 보여준다.
  async function handleSaveSchedule() {
    if (!requireAdmin()) return;
    const snap = savedSnapshotRef.current;
    if (!snap || changeLog.length === 0) { showSuccess('저장할 변경 사항이 없습니다.'); return; }
    setSavingSchedule(true);
    try {
      const snapZonesById = new Map(snap.zones.map(z => [z.id, z]));
      const changedZones = zones.filter(z => snapZonesById.get(z.id) !== z);
      const savedZones = await Promise.all(changedZones.map(z => upsertZone(z)));
      fetchCompletions().then(comps => setCompletions(new Set((comps || []).map(c => `${c.zoneId}_${c.num}`)))).catch(() => {}); // 시작일 변경으로 옮겨진 완료 기록 반영
      // 저장하면서 완료한 회차가 고정(done_pins)됐으면 화면에도 바로 반영 — 시작일을 바꿔도 완료한 일정이 제자리에 보이게
      const pinById = new Map(savedZones.filter(x => x && x.done_pins).map(x => [String(x.id), x.done_pins]));
      const zonesAfterSave = pinById.size ? zones.map(z => (pinById.has(String(z.id)) ? { ...z, done_pins: pinById.get(String(z.id)) } : z)) : zones;
      if (pinById.size) setZones(zonesAfterSave);

      const addedBlocked = [...blockedDates].filter(d => !snap.blockedDates.has(d));
      const removedBlocked = [...snap.blockedDates].filter(d => !blockedDates.has(d));
      await Promise.all([
        ...addedBlocked.map(d => setBlockedDate(d, true)),
        ...removedBlocked.map(d => setBlockedDate(d, false)),
      ]);

      const drafts = tempSchedules.filter(t => t._draftNew);
      const savedDrafts = await Promise.all(drafts.map(t => {
        const { _draftNew, id, ...rest } = t;
        return addTempSchedule(rest);
      }));
      const toDelete = pendingTempDeletesRef.current;
      await Promise.all(toDelete.map(id => deleteTempSchedule(id)));

      // 이미 저장된 임시일정 중 이름 등이 수정된 것만 업데이트 (초안 스냅샷과 참조가 달라진 것)
      const snapTempById = new Map(snap.tempSchedules.map(t => [t.id, t]));
      const changedTemp = tempSchedules.filter(t => !t._draftNew && snapTempById.get(t.id) && snapTempById.get(t.id) !== t);
      await Promise.all(changedTemp.map(t => updateTempSchedule(t)));

      const finalTemp = tempSchedules.map(t => {
        if (!t._draftNew) return t;
        const idx = drafts.indexOf(t);
        return savedDrafts[idx] || t;
      });
      setTempSchedules(finalTemp);
      pendingTempDeletesRef.current = [];

      savedSnapshotRef.current = { zones: zonesAfterSave, blockedDates: new Set(blockedDates), tempSchedules: finalTemp };
      window.electronAPI?.notifyDataChanged?.();
      const msgs = changeLog.map(c => c.msg);
      setChangeSummary(msgs);
      recordChangeHistory(msgs);
      setChangeLog([]);

      // 저장한 일정을 다른 PC와 공유하기 위해 공유 동기화(Gist)에 자동 업로드한다.
      // 공유 설정(Gist ID + 토큰)이 없으면 조용히 건너뛴다.
      try {
        const cfg = await syncGetConfig();
        if (cfg?.gistId && cfg?.hasToken) {
          const r = await syncUpload();
          setSaveSyncNote(r?.ok
            ? '🔄 다른 PC와 공유 완료'
            : `⚠ 공유 업로드 실패: ${r?.error || ''} (사이드바 "지금 동기화"에서 다시 시도하세요)`);
        } else {
          setSaveSyncNote(null);
        }
      } catch {
        setSaveSyncNote('⚠ 공유 업로드 중 오류가 발생했습니다. 사이드바 "지금 동기화"에서 다시 시도하세요.');
      }
    } catch (e) {
      showError('저장 실패: ' + e.message);
    } finally {
      setSavingSchedule(false);
    }
  }

  // 사이드바에서 다른 메뉴로 이동하기 전에(App.jsx) 저장하지 않은 일정 초안이
  // 있는지 확인하고, 있으면 그대로 저장/취소하게 해주는 외부용 창구.
  useImperativeHandle(ref, () => ({
    hasUnsavedChanges: () => changeLog.length > 0,
    saveChanges: handleSaveSchedule,
    discardChanges: handleRevertDraft,
  }), [changeLog, handleSaveSchedule, handleRevertDraft]);

  const selDow = selectedDay ? new Date(selectedDay + 'T00:00:00').getDay() : 0;
  const isSelHol = selectedDay ? !!holidays[selectedDay] : false;
  const hdBg = (selDow === 0 || isSelHol) ? 'bg-red-500' : selDow === 6 ? 'bg-blue-600' : 'bg-gray-600';
  const hdSub = (selDow === 0 || isSelHol) ? 'text-red-200' : selDow === 6 ? 'text-blue-200' : 'text-gray-300';

  return (
    <div className="p-6 space-y-5">

      {/* 오류/성공 알림 스택 — 서로 겹쳐서 가려지지 않도록 세로로 쌓아 각각 독립적으로 표시 */}
      {toasts.length > 0 && (
        <div className="fixed top-4 right-4 z-[200] flex flex-col gap-2 max-w-sm">
          {toasts.map(t => (
            <div
              key={t.id}
              className={`px-4 py-3 rounded-xl shadow-xl flex items-start gap-3 ${t.type === 'error' ? 'bg-red-500 text-white' : 'bg-green-600 text-white'}`}
            >
              <span className="text-base shrink-0 mt-0.5">{t.type === 'error' ? '⚠' : '✓'}</span>
              <span className="text-sm font-medium flex-1 leading-snug">{t.message}</span>
              <button
                onClick={() => setToasts(prev => prev.filter(x => x.id !== t.id))}
                className={`text-lg leading-none shrink-0 ${t.type === 'error' ? 'text-red-200 hover:text-white' : 'text-green-200 hover:text-white'}`}
              >✕</button>
            </div>
          ))}
        </div>
      )}

      {/* 일정 저장 완료 후 변동 내역 알람 */}
      {changeSummary && (
        <div className="fixed inset-0 z-[250] flex items-center justify-center bg-black/40" onClick={() => { setChangeSummary(null); setSaveSyncNote(null); }}>
          <div className="bg-white rounded-2xl shadow-2xl w-[420px] max-w-[92vw] max-h-[80vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-gray-100 flex items-center gap-2">
              <span className="text-lg">🔔</span>
              <h3 className="text-base font-bold text-gray-900">일정이 저장되었습니다</h3>
            </div>
            <div className="px-5 py-3 overflow-y-auto flex-1">
              <p className="text-xs text-gray-400 mb-2">변경 내역 {changeSummary.length}건</p>
              <ul className="space-y-1.5">
                {changeSummary.map((msg, i) => (
                  <li key={i} className="text-sm text-gray-700 bg-gray-50 border border-gray-100 rounded-lg px-3 py-2">{msg}</li>
                ))}
              </ul>
              {saveSyncNote && (
                <p className={`text-xs mt-3 ${saveSyncNote.startsWith('⚠') ? 'text-red-500' : 'text-emerald-600'}`}>{saveSyncNote}</p>
              )}
            </div>
            <div className="px-5 py-3 border-t border-gray-100">
              <button onClick={() => { setChangeSummary(null); setSaveSyncNote(null); }}
                className="w-full py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700">확인</button>
            </div>
          </div>
        </div>
      )}

      {/* 일정변경 알람 내역 (이 PC에 저장된 지난 저장 이력) */}
      {showChangeHistory && (
        <div className="fixed inset-0 z-[250] flex items-center justify-center bg-black/40" onClick={() => setShowChangeHistory(false)}>
          <div className="bg-white rounded-2xl shadow-2xl w-[460px] max-w-[92vw] max-h-[80vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-gray-100 flex items-center gap-2">
              <span className="text-lg">🔔</span>
              <h3 className="text-base font-bold text-gray-900">일정변경 알람 내역</h3>
              <span className="text-xs text-gray-400">(이 PC · 최근 {CHANGE_HISTORY_MAX}건)</span>
            </div>
            <div className="px-5 py-3 overflow-y-auto flex-1">
              {changeHistory.length === 0 ? (
                <p className="text-sm text-gray-400 py-4 text-center">저장된 일정변경 내역이 없습니다.</p>
              ) : (
                <ul className="space-y-3">
                  {changeHistory.map((h, i) => (
                    <li key={i} className="border border-gray-100 rounded-lg overflow-hidden">
                      <div className="px-3 py-1.5 bg-gray-50 text-xs font-semibold text-gray-600 flex items-center gap-1.5">
                        <span>{new Date(h.ts).toLocaleString('ko-KR', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                        {h.source === 'sync' && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-600 font-medium">동기화 수신</span>
                        )}
                        <span className="text-gray-400 font-normal ml-auto">{h.changes.length}건</span>
                      </div>
                      <ul className="divide-y divide-gray-50">
                        {h.changes.map((msg, j) => (
                          <li key={j} className="px-3 py-1.5 text-sm text-gray-700">{msg}</li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="px-5 py-3 border-t border-gray-100 flex gap-2">
              {changeHistory.length > 0 && (
                <button
                  onClick={() => {
                    setChangeHistory([]);
                    try { localStorage.removeItem(CHANGE_HISTORY_KEY); } catch { /* ignore */ }
                  }}
                  className="px-4 py-2 border border-gray-300 text-gray-500 rounded-lg text-sm hover:bg-gray-50"
                >내역 지우기</button>
              )}
              <button onClick={() => setShowChangeHistory(false)}
                className="flex-1 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700">닫기</button>
            </div>
          </div>
        </div>
      )}

      {/* Phase transition modal */}
      {phasePrompt && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-black/40">
          <div className="bg-white rounded-2xl shadow-2xl w-80 p-6">
            <h3 className="text-base font-bold text-gray-900 mb-1">
              {phasePrompt.label || `${phasePrompt.nextGrade} 단계 추가`}
            </h3>
            <p className="text-sm text-gray-500 mb-4">
              <span className="font-semibold text-gray-700">{phasePrompt.zoneName}</span> 구역에{' '}
              <span className={`font-bold px-1.5 py-0.5 rounded text-xs ${GRADE_COLORS[phasePrompt.nextGrade] || 'bg-gray-100 text-gray-600'}`}>
                {phasePrompt.nextGrade}
              </span>{' '}
              행을 추가합니다. 이미 있으면 시작일만 업데이트됩니다.
            </p>
            <label className="block text-xs text-gray-500 mb-1">{phasePrompt.nextGrade} 시작일</label>
            <input
              type="date"
              value={phasePrompt.dateStr}
              onChange={e => setPhasePrompt(prev => ({ ...prev, dateStr: e.target.value }))}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 mb-4"
            />
            <div className="flex gap-2 justify-end">
              <button
                onClick={() => setPhasePrompt(null)}
                className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200"
              >취소</button>
              <button
                onClick={() => handlePhaseTransition(phasePrompt.zoneId, phasePrompt.nextGrade, phasePrompt.dateStr)}
                disabled={!phasePrompt.dateStr}
                className="px-4 py-2 text-sm text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-40"
              >{phasePrompt.nextGrade} 추가/업데이트</button>
            </div>
          </div>
        </div>
      )}

      {/* Completion confirm modal */}
      {completionPrompt && (() => {
        const { zoneId, zoneName, grade, num, isCompleted } = completionPrompt;
        const base = `${zoneId}_${num}`;
        const z = zones.find(x => x.id === zoneId);
        const hasMicro = !!(z && (z.points_float || z.points_fall || z.points_surface));
        const hasParticle = !!(z && z.points_particle);
        // 균·부유입자가 모두 있는 구역은 따로 담당자·소요시간을 받는다. 그 외에는 한 줄(구분 없음).
        const rows = hasMicro && hasParticle
          ? [{ part: 'micro', label: '🦠 균', key: `${base}:micro` }, { part: 'particle', label: '🔬 부유입자', key: `${base}:particle` }]
          : [{ part: 'all', label: '', key: base }];
        const whoOf = (r) => assignees[r.key] || (rows.length > 1 ? assignees[base] : '') || '';
        const pick = (r, name) => {
          assignSchedule(zoneId, num, name, r.part === 'all' ? undefined : r.part);
          // 예전에 구분 없이 배정해 둔 사람은 두 줄에 나눠 옮겨 둔다
          if (rows.length > 1 && assignees[base]) {
            const other = rows.find(x => x !== r);
            if (!assignees[other.key]) assignSchedule(zoneId, num, assignees[base], other.part);
            assignSchedule(zoneId, num, '');
          }
        };
        const buildParts = () => rows.map(r => ({ part: r.part, assignee: whoOf(r), minutes: Number(compMinutes[r.part]) || null }));
        const finish = () => { setCompletionPrompt(null); silentSyncUpload(); };
        const complete = async () => {
          // 소요시간은 통계용이라 비워 둬도 완료 처리한다(적은 값이 이상할 때만 막음)
          if (rows.some(r => compMinutes[r.part] !== undefined && compMinutes[r.part] !== '' && !(Number(compMinutes[r.part]) > 0))) { setCompError('소요시간은 1분 이상으로 적거나 비워 두세요.'); return; }
          const parts = buildParts();
          await setCompletion(zoneId, num, parts);
          setCompletions(prev => new Set([...prev, base]));
          setCompParts(prev => ({ ...prev, [base]: parts }));
          // 측정완료는 "일정 저장하기"를 거치지 않으므로 여기서 바로 공유 동기화한다(알림 없이 조용히 업로드).
          finish();
        };
        return (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-black/40" onClick={() => setCompletionPrompt(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-[22rem] p-6" onClick={e => e.stopPropagation()}>
            <h3 className="text-base font-bold text-gray-900 mb-1">
              {isCompleted ? '측정 완료 기록' : '측정 완료 처리'}
            </h3>
            <p className="text-sm text-gray-500 mb-4">
              <span className="font-semibold text-gray-800">{zoneName}[{grade}]</span><br/>
              {num}번째 측정{isCompleted ? '은 완료되었습니다. 소요시간을 고치거나 완료를 취소할 수 있습니다.' : '을 완료 처리 하시겠습니까?'}
            </p>

            {/* 담당자·소요시간 — 담당자 배정은 관리자만 바꿀 수 있고, 소요시간은 통계용으로 분 단위로 적는다. */}
            <div className="mb-4 space-y-3">
              {rows.map(r => (
                <div key={r.part}>
                  {r.label && <p className="text-xs font-bold text-gray-700 mb-1">{r.label}</p>}
                  <div className="flex items-end gap-2">
                    <div className="flex-1 min-w-0">
                      <label className="block text-xs font-medium text-gray-500 mb-1">담당자</label>
                      {adminUnlocked ? (
                        <select value={whoOf(r)} onChange={e => pick(r, e.target.value)}
                          className="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500">
                          <option value="">(배정 안 함)</option>
                          {memberNames.map(n => <option key={n} value={n}>{n}</option>)}
                        </select>
                      ) : (
                        <p className="text-sm text-gray-700 py-1.5">{whoOf(r) || '배정 안 됨'}</p>
                      )}
                    </div>
                    <div className="w-28 shrink-0">
                      <label className="block text-xs font-medium text-gray-500 mb-1">소요시간(분)</label>
                      <input type="number" min="1" max="1440" step="1" inputMode="numeric" value={compMinutes[r.part] ?? ''} placeholder="선택 (예: 30)"
                        onChange={e => { setCompMinutes(m => ({ ...m, [r.part]: e.target.value })); setCompError(''); }}
                        onKeyDown={e => { if (e.key === 'Enter' && !isCompleted) complete(); }}
                        className="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm text-right focus:outline-none focus:ring-1 focus:ring-blue-500" />
                    </div>
                  </div>
                </div>
              ))}
              {!adminUnlocked && <p className="text-[11px] text-gray-400">담당자는 관리자만 배정할 수 있습니다.</p>}
              {compError && <p className="text-xs text-red-500 font-medium">{compError}</p>}
            </div>

            <div className="flex gap-2 justify-end">
              <button onClick={() => setCompletionPrompt(null)}
                className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">{isCompleted ? '닫기' : '취소'}</button>
              {isCompleted && (
                <button
                  onClick={async () => {
                    await deleteCompletion(zoneId, num);
                    setCompletions(prev => { const n = new Set(prev); n.delete(base); return n; });
                    setCompParts(prev => { const n = { ...prev }; delete n[base]; return n; });
                    finish();
                  }}
                  className="px-3 py-2 text-sm text-white rounded-lg bg-red-500 hover:bg-red-600">완료 취소</button>
              )}
              <button onClick={complete}
                className={`px-4 py-2 text-sm text-white rounded-lg ${isCompleted ? 'bg-blue-600 hover:bg-blue-700' : 'bg-green-600 hover:bg-green-700'}`}
              >{isCompleted ? '시간 저장' : '완료 처리'}</button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* 연장기록 (이 PC에만 저장) */}
      {overtimeEdit && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-black/40" onClick={() => setOvertimeEdit(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-[34rem] max-w-[95vw] p-6" onClick={e => e.stopPropagation()}>
            <h3 className={`text-base font-bold mb-1 ${overtimeEdit.special ? 'text-red-600' : 'text-gray-900'}`}>{overtimeEdit.target ? `${overtimeEdit.target} 휴가 입력 (관리자)` : overtimeEdit.special ? '특근 기록 (주말·공휴일)' : '조출 · 연장 · 휴가 기록'}</h3>
            <p className="text-sm text-gray-400 mb-1">{overtimeEdit.date}</p>
            <p className="text-[11px] text-amber-600 mb-4">
              {currentMember && teamInfo.team
                ? `이 PC에 저장됩니다. 팀(${teamInfo.team.name}) 설정에 따라 ${['leave:휴가', 'early:조출', 'overtime:연장', 'special:특근', 'memo:내용'].filter(x => teamInfo.team.share?.[x.split(':')[0]]).map(x => x.split(':')[1]).join('·') || '없음'}만 같은 팀원에게 공유됩니다.`
                : '이 PC에만 저장되며 공유·동기화·백업에 포함되지 않습니다.'}
            </p>
            {currentMember?.isAdmin && (
              <label className="flex items-center gap-2 text-xs text-gray-600 mb-3">
                👑 입력 대상
                <select value={overtimeEdit.target || ''}
                  onChange={e => { const v = e.target.value; setOvertimeEdit(p => ({ ...p, target: v, tLeave: v ? adminLeaveOf(v, p.date) : '' })); }}
                  className="border border-gray-200 rounded px-2 py-1 text-xs bg-white">
                  <option value="">본인 ({currentMember.username})</option>
                  {adminTargets.members.filter(m => m.username !== currentMember.username).map(m => {
                    const tn = adminTargets.teams.find(t => t.id === m.teamId)?.name;
                    return <option key={m.id} value={m.username} disabled={!tn}>{m.username}{tn ? ` · ${tn}` : ' (팀 없음)'}</option>;
                  })}
                </select>
                <span className="text-[11px] text-gray-400">다른 사람을 고르면 그 사람의 휴가를 대신 입력합니다</span>
              </label>
            )}
            {currentMember?.isAdmin && !overtimeEdit.target && (() => {
              const mine = (teamInfo.records || []).filter(r => r.byAdmin && r.date === overtimeEdit.date);
              if (mine.length === 0) return null;
              return (
                <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50/60 p-2.5">
                  <p className="text-xs font-semibold text-amber-800 mb-1.5">👑 이 날짜에 대신 입력한 휴가 — 수정·삭제</p>
                  {mine.map(r => {
                    const cur = adminEdits[r.id] ?? r.leave;
                    return (
                      <div key={r.id} className="flex items-center gap-2 mb-1 text-xs">
                        <span className="w-20 truncate font-medium text-gray-700" title={`${r.username}${r.teamName ? ` · ${r.teamName}` : ''}`}>{r.username}</span>
                        <select value={cur} onChange={e => setAdminEdits(p => ({ ...p, [r.id]: e.target.value }))}
                          className="border border-gray-200 rounded px-1.5 py-1 bg-white">
                          <option value="annual">연차</option><option value="am">오전반차</option><option value="pm">오후반차</option>
                        </select>
                        <button disabled={cur === r.leave} onClick={() => saveAdminLeave(r.date, r.username, cur)}
                          className="px-2 py-1 rounded bg-red-500 text-white disabled:opacity-30 hover:bg-red-600">수정</button>
                        <button onClick={() => saveAdminLeave(r.date, r.username, '')}
                          className="px-2 py-1 rounded bg-white border border-red-200 text-red-500 hover:bg-red-50">삭제</button>
                      </div>
                    );
                  })}
                  <p className="text-[10px] text-gray-400 mt-1">본인이 직접 기록한 휴가는 본인만 수정·삭제할 수 있습니다.</p>
                </div>
              );
            })()}
            {overtimeEdit.target ? (
              <>
                <label className="block text-xs text-gray-500 mb-1">휴가</label>
                <div className="flex gap-1.5 mb-3">
                  {[['', '없음'], ['annual', '연차'], ['am', '오전반차'], ['pm', '오후반차']].map(([v, label]) => (
                    <button key={v || 'none'} type="button" onClick={() => setOvertimeEdit(p => ({ ...p, tLeave: v }))}
                      className={`flex-1 py-1.5 text-xs rounded-lg border transition-colors ${overtimeEdit.tLeave === v ? 'bg-red-500 text-white border-red-500 font-semibold' : 'bg-white text-gray-500 border-gray-200 hover:bg-gray-50'}`}>{label}</button>
                  ))}
                </div>
                <p className="text-[11px] text-gray-400 mb-5">관리자가 대신 입력한 휴가는 {overtimeEdit.target}님의 팀원에게 공유되며, 본인 PC의 자동 공유가 지우지 않습니다.</p>
                <div className="flex gap-2 justify-end">
                  {adminLeaveOf(overtimeEdit.target, overtimeEdit.date) && (
                    <button onClick={() => saveAdminLeave(overtimeEdit.date, overtimeEdit.target, '')}
                      className="mr-auto px-4 py-2 text-sm text-red-500 bg-red-50 rounded-lg hover:bg-red-100">삭제</button>
                  )}
                  <button onClick={() => setOvertimeEdit(null)} className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">취소</button>
                  <button onClick={() => saveAdminLeave(overtimeEdit.date, overtimeEdit.target, overtimeEdit.tLeave)}
                    className="px-4 py-2 text-sm text-white bg-red-500 rounded-lg hover:bg-red-600">저장</button>
                </div>
              </>
            ) : (
              <>
            {overtimeEdit.special ? (
              <div className="mb-5">
                <label className="block text-xs text-gray-500 mb-1">몇 시부터 몇 시까지 했나요? (달력에 빨간 배지로 표시)</label>
                <div className="flex items-center gap-2 mb-3">
                  <input type="time" value={overtimeEdit.workStart}
                    onChange={e => setOvertimeEdit(p => ({ ...p, workStart: e.target.value }))}
                    className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-400" />
                  <span className="text-sm text-gray-500">부터</span>
                  <input type="time" value={overtimeEdit.workEnd}
                    onChange={e => setOvertimeEdit(p => ({ ...p, workEnd: e.target.value }))}
                    className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-400" />
                  <span className="text-sm text-gray-500">까지</span>
                </div>
                <label className="block text-xs text-gray-500 mb-1">특근 내용</label>
                <textarea
                  value={overtimeEdit.memo}
                  onChange={e => setOvertimeEdit(p => ({ ...p, memo: e.target.value }))}
                  rows={4}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-400 resize-none"
                  placeholder="특근 사유, 작업 내용 등을 기록하세요"
                />
              </div>
            ) : (
              <>
            <label className="block text-xs text-gray-500 mb-1">휴가</label>
            <div className="flex gap-1.5 mb-4">
              {[['', '없음'], ['annual', '연차'], ['am', '오전반차'], ['pm', '오후반차']].map(([v, label]) => (
                <button key={v || 'none'} type="button"
                  onClick={() => setOvertimeEdit(p => ({ ...p, leave: v }))}
                  className={`flex-1 py-1.5 text-xs rounded-lg border transition-colors ${
                    overtimeEdit.leave === v
                      ? 'bg-red-500 text-white border-red-500 font-semibold'
                      : 'bg-white text-gray-500 border-gray-200 hover:bg-gray-50'
                  }`}>{label}</button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-4 mb-5">
              {[
                ['조출', 'early', 'earlyMemo', '조출 사유, 일찍 시작한 작업 등'],
                ['연장', 'hours', 'memo', '연장 사유, 작업 내용, 휴가 메모 등'],
              ].map(([label, hKey, mKey, ph]) => (
                <div key={hKey}>
                  <label className="block text-xs text-gray-500 mb-1">{label} 시간 (달력에 표시)</label>
                  <div className="flex items-center gap-2 mb-2">
                    <input
                      type="number" min="0" max="24" step="1"
                      value={overtimeEdit[hKey]}
                      onChange={e => setOvertimeEdit(p => ({ ...p, [hKey]: e.target.value }))}
                      className="w-24 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-400"
                      placeholder="0"
                    />
                    <span className="text-sm text-gray-500">시간</span>
                  </div>
                  <label className="block text-xs text-gray-500 mb-1">{label} 내용</label>
                  <textarea
                    value={overtimeEdit[mKey]}
                    onChange={e => setOvertimeEdit(p => ({ ...p, [mKey]: e.target.value }))}
                    rows={4}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-400 resize-none"
                    placeholder={ph}
                  />
                </div>
              ))}
            </div>
              </>
            )}
            <div className="flex gap-2 justify-end">
              {overtime[overtimeEdit.date] && (
                <button onClick={() => saveOvertime(overtimeEdit.date)}
                  className="mr-auto px-4 py-2 text-sm text-red-500 bg-red-50 rounded-lg hover:bg-red-100">삭제</button>
              )}
              <button onClick={() => setOvertimeEdit(null)}
                className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">취소</button>
              <button onClick={() => saveOvertime(overtimeEdit.date, overtimeEdit)}
                className="px-4 py-2 text-sm text-white bg-amber-500 rounded-lg hover:bg-amber-600">저장</button>
            </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* 임시일정 삭제 확인 */}
      {deleteTempPrompt && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-black/40" onClick={() => setDeleteTempPrompt(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-80 p-6" onClick={e => e.stopPropagation()}>
            <h3 className="text-base font-bold text-gray-900 mb-1">임시 일정 삭제</h3>
            <p className="text-sm text-gray-500 mb-4">
              <span className="font-semibold text-gray-800">{deleteTempPrompt.name}</span>을(를) 삭제하시겠습니까?
            </p>
            <div className="flex gap-2 justify-end">
              <button onClick={() => setDeleteTempPrompt(null)}
                className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">취소</button>
              <button onClick={confirmDeleteTemp}
                className="px-4 py-2 text-sm text-white rounded-lg bg-red-500 hover:bg-red-600">삭제</button>
            </div>
          </div>
        </div>
      )}

      {/* 그룹 일정 함께 이동 확인 */}
      {groupMovePrompt && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-black/40" onClick={() => setGroupMovePrompt(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-96 p-6" onClick={e => e.stopPropagation()}>
            <h3 className="text-base font-bold text-gray-900 mb-1">그룹 일정 함께 이동</h3>
            <p className="text-sm text-gray-500 mb-3">
              이 일정은 <span className="font-semibold text-blue-600">{groupMovePrompt.groupName}</span> 그룹에 속합니다.<br/>
              같은 날의 그룹 일정 <span className="font-semibold text-gray-800">{groupMovePrompt.members.length}건</span>을 <span className="font-semibold text-gray-800">{groupMovePrompt.dateStr}</span>(으)로 함께 옮길까요?
            </p>
            <div className="max-h-32 overflow-y-auto mb-4 rounded-lg bg-gray-50 border border-gray-100 divide-y divide-gray-100">
              {groupMovePrompt.members.map(m => (
                <div key={`${m.zoneId}_${m.num}`} className="px-3 py-1.5 text-xs text-gray-600 flex items-center justify-between">
                  <span className="truncate">{m.label}</span>
                  {(groupMovePrompt.dateStr < m.min || groupMovePrompt.dateStr > m.max)
                    && <span className="shrink-0 ml-2 text-[10px] text-amber-500">범위 밖·제외</span>}
                </div>
              ))}
            </div>
            <div className="flex gap-2 justify-end">
              <button onClick={() => setGroupMovePrompt(null)} title="옮기지 않고 닫기"
                className="mr-auto px-4 py-2 text-sm text-gray-500 rounded-lg hover:bg-gray-100">취소</button>
              <button onClick={() => confirmGroupMove(false)}
                className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">이 일정만 이동</button>
              <button onClick={() => confirmGroupMove(true)}
                className="px-4 py-2 text-sm text-white bg-blue-600 rounded-lg hover:bg-blue-700">그룹 전체 이동</button>
            </div>
          </div>
        </div>
      )}

      {/* Add temp schedule popup */}
      {addSchedPopup && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-black/40" onClick={() => setAddSchedPopup(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-80 p-6" onClick={e => e.stopPropagation()}>
            <h3 className="text-base font-bold text-gray-900 mb-1">임시 일정 추가</h3>
            <p className="text-sm text-gray-400 mb-4">{addSchedPopup.date}</p>
            <label className="block text-xs text-gray-500 mb-1">이름</label>
            <input
              type="text"
              value={addSchedName}
              onChange={e => setAddSchedName(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && addSchedName.trim()) document.getElementById('add-sched-submit')?.click(); }}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-orange-400 mb-4"
              placeholder="일정 이름 입력..."
              autoFocus
            />
            <label className="block text-xs text-gray-500 mb-2">측정 포인트 수</label>
            <div className="grid grid-cols-4 gap-2 mb-5">
              {[['float','부유균'],['fall','낙하균'],['surface','표면균'],['particle','부유입자']].map(([key, label]) => (
                <div key={key} className="flex flex-col items-center gap-1">
                  <span className="text-[10px] text-gray-400">{label}</span>
                  <input
                    type="number"
                    min="0"
                    max="999"
                    value={addSchedPts[key]}
                    onChange={e => setAddSchedPts(prev => ({ ...prev, [key]: e.target.value }))}
                    className="w-full text-xs border border-gray-200 rounded px-1 py-1 text-center focus:outline-none focus:ring-1 focus:ring-orange-400"
                    placeholder="0"
                  />
                </div>
              ))}
            </div>
            <div className="flex gap-2 justify-end">
              <button onClick={() => setAddSchedPopup(null)} className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">취소</button>
              <button
                id="add-sched-submit"
                disabled={!addSchedName.trim()}
                onClick={() => {
                  if (!addSchedName.trim()) return;
                  // 저장하기 전까지는 로컬 임시 id로만 보관 (_draftNew), 저장 시 실제로 생성된다.
                  const entry = {
                    id: `draft-${Date.now()}-${Math.random().toString(36).slice(2)}`,
                    date: addSchedPopup.date,
                    name: addSchedName.trim(),
                    points_surface: parseInt(addSchedPts.surface) || 0,
                    points_float: parseInt(addSchedPts.float) || 0,
                    points_fall: parseInt(addSchedPts.fall) || 0,
                    points_particle: parseInt(addSchedPts.particle) || 0,
                    _draftNew: true,
                  };
                  setTempSchedules(prev => [...prev, entry]);
                  logChange(`임시일정 추가: ${entry.name} (${entry.date})`);
                  showSuccess('임시 일정을 추가했습니다. "일정 저장하기"를 눌러야 반영됩니다.');
                  setAddSchedPopup(null);
                  setAddSchedName('');
                  setAddSchedPts({ surface: '', float: '', fall: '', particle: '' });
                }}
                className="px-4 py-2 text-sm text-white bg-orange-500 rounded-lg hover:bg-orange-600 disabled:opacity-40"
              >추가</button>
            </div>
          </div>
        </div>
      )}

      {/* Schedule optimize popup */}
      {optimizePopup && (() => {
        const prefix = `${year}-${String(month).padStart(2, '0')}-`;
        const sp = z => ({ s: z.points_surface||0, f: z.points_float||0, l: z.points_fall||0, p: z.points_particle||0 });
        // Per-(cat,date) type sums
        const catDateType = {}; // cat -> date -> {s,f,l,p}
        Object.entries(scheduleByDate).forEach(([ds, arr]) => {
          if (!ds.startsWith(prefix)) return;
          arr.forEach(({ zone }) => {
            const pts = sp(zone);
            if (!catDateType[zone.category]) catDateType[zone.category] = {};
            const cur = catDateType[zone.category][ds] || (catDateType[zone.category][ds] = {s:0,f:0,l:0,p:0});
            cur.s+=pts.s; cur.f+=pts.f; cur.l+=pts.l; cur.p+=pts.p;
          });
        });
        // 질소+압축공기 combined per date
        const combDay = {};
        Object.entries(scheduleByDate).forEach(([ds, arr]) => {
          if (!ds.startsWith(prefix)) return;
          arr.forEach(({ zone }) => {
            if (zone.category === '질소가스' || zone.category === '압축공기') {
              const p = sp(zone); combDay[ds] = (combDay[ds]||0)+p.s+p.f+p.l+p.p;
            }
          });
        });
        Object.entries(tempByDate).forEach(([ds, arr]) => {
          if (!ds.startsWith(prefix)) return;
          arr.forEach(t => { const p=sp(t); combDay[ds]=(combDay[ds]||0)+p.s+p.f+p.l+p.p; });
        });
        const caps = { s: parseInt(optimizeCapacities.surface)||0, f: parseInt(optimizeCapacities.float)||0, l: parseInt(optimizeCapacities.fall)||0, p: parseInt(optimizeCapacities.particle)||0, comb: parseInt(optimizeCapacities.combined)||0 };
        let violations = 0;
        Object.values(catDateType).forEach(dateMp => Object.values(dateMp).forEach(t => {
          if (caps.s>0&&t.s>caps.s) violations++;
          if (caps.f>0&&t.f>caps.f) violations++;
          if (caps.l>0&&t.l>caps.l) violations++;
          if (caps.p>0&&t.p>caps.p) violations++;
        }));
        if (caps.comb>0) Object.values(combDay).forEach(v => { if(v>caps.comb) violations++; });

        const CAP_FIELDS = [['float','부유균','blue'],['fall','낙하균','orange'],['surface','표면균','green'],['particle','부유입자(공조)','pink']];
        return (
          <div className="fixed inset-0 z-[150] flex items-center justify-center bg-black/40" onClick={() => !optimizing && setOptimizePopup(false)}>
            <div className="bg-white rounded-2xl shadow-2xl w-[420px] p-6" onClick={e => e.stopPropagation()}>
              <h3 className="text-base font-bold text-gray-900 mb-1">⚖ 일정 최적화</h3>
              <p className="text-xs text-gray-400 mb-4 leading-relaxed">
                {year}년 {MONTH_KR[month - 1]} 일정을 <b>①그룹 → ②측정주기(유형별 용량) → ③빈 날 채우기</b> 순서로 배정합니다.
                같은 그룹 측정을 먼저 같은 날로 모으고, 그 다음 하루 포인트가 설정값을 넘는 날을 측정주기 내
                여유일로 옮기며, 그래도 일정이 하나도 없는 날이 남으면 이동 가능한 측정을 채워 넣습니다.
                그룹·측정주기 배정이 항상 우선이므로, 그룹에 속한 구역의 측정은 빈 날 채우기로
                다시 흩어지지 않습니다.
                공조·질소가스·압축공기는 <b>각각 따로</b> 계산되며, 질소+압축공기는 합산도 확인합니다. (완료·임시 고정)
                주말·공휴일·일정비우기로 설정된 날은 제외합니다. (최대값을 비워둬도 ①③은 동작합니다)
              </p>

              <div className="space-y-2 mb-4">
                <p className="text-xs font-semibold text-gray-600 mb-1">공조 — 유형별 하루 최대 (0 = 제한없음)</p>
                <div className="grid grid-cols-2 gap-2">
                  {CAP_FIELDS.map(([key, label]) => (
                    <div key={key} className="flex items-center gap-2">
                      <span className="text-xs text-gray-500 w-24 shrink-0">{label}</span>
                      <input type="number" min="0" max="9999"
                        value={optimizeCapacities[key]}
                        onChange={e => setOptimizeCapacities(prev => ({ ...prev, [key]: e.target.value }))}
                        className="flex-1 border border-gray-200 rounded px-2 py-1 text-xs text-center focus:outline-none focus:ring-1 focus:ring-indigo-500"
                        placeholder="0"
                      />
                    </div>
                  ))}
                </div>
                <div className="border-t border-gray-100 pt-2 mt-1">
                  <p className="text-xs font-semibold text-gray-600 mb-1">질소가스 + 압축공기 합산 최대</p>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-gray-500 w-24 shrink-0">합산 합계</span>
                    <input type="number" min="0" max="9999"
                      value={optimizeCapacities.combined}
                      onChange={e => setOptimizeCapacities(prev => ({ ...prev, combined: e.target.value }))}
                      className="w-24 border border-gray-200 rounded px-2 py-1 text-xs text-center focus:outline-none focus:ring-1 focus:ring-purple-500"
                      placeholder="0"
                    />
                  </div>
                </div>
              </div>

              <div className={`rounded-lg px-3 py-2 mb-4 ${violations > 0 ? 'bg-red-50' : 'bg-green-50'}`}>
                <p className={`text-sm font-bold ${violations > 0 ? 'text-red-600' : 'text-green-600'}`}>
                  현재 위반 {violations}건
                  <span className="text-xs font-normal ml-2 text-gray-400">(현재 달력 기준, 설정값 적용 시)</span>
                </p>
              </div>

              <div className="flex gap-2 justify-end">
                <button onClick={() => setOptimizePopup(false)} disabled={optimizing}
                  className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200 disabled:opacity-40">취소</button>
                <button onClick={handleOptimize} disabled={optimizing}
                  className="px-4 py-2 text-sm text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 disabled:opacity-40">
                  {optimizing ? '재배치 중...' : '최적화 실행'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {calSettingsPopup && (
        <CalendarSettingsDialog weekStart={weekStart} onChangeWeekStart={changeWeekStart} holidayDefs={holidayDefs} setHolidayDefs={setHolidayDefs}
          year={year} onClose={() => setCalSettingsPopup(false)} />
      )}

      {/* Chip color picker popover */}
      {colorPicker && (
        <div
          ref={colorPickerRef}
          className="fixed z-[300] bg-white rounded-xl shadow-2xl border border-gray-200 p-4 w-52"
          style={{ left: colorPicker.x, top: colorPicker.y }}
        >
          <div className="flex items-center justify-between mb-3">
            <span className="text-sm font-semibold text-gray-800">{colorPicker.label} 색상</span>
            <button onClick={() => setColorPicker(null)} className="text-gray-400 hover:text-gray-700 text-lg leading-none">✕</button>
          </div>

          {/* Preview */}
          <div className="flex justify-center mb-3 py-2 bg-gray-50 rounded-lg">
            <span
              className="text-xs px-2 py-0.5 rounded font-medium"
              style={colorPicker.type === 'cat'
                ? { backgroundColor: chipColors[colorPicker.key]?.bg, borderColor: chipColors[colorPicker.key]?.border, borderWidth: 1, borderStyle: 'solid', color: '#374151' }
                : colorPicker.type === 'calib'
                ? { backgroundColor: chipColors.calib?.bg, borderColor: chipColors.calib?.border, borderWidth: 1, borderStyle: 'solid', color: chipColors.calib?.text }
                : { color: chipColors[colorPicker.key]?.text, fontWeight: 700, fontSize: '0.8rem' }
              }
            >
              {colorPicker.type === 'cat' ? `${colorPicker.label}[P1]` : colorPicker.label}
            </span>
          </div>

          <div className="space-y-2.5">
            {(colorPicker.type === 'cat' || colorPicker.type === 'calib') && (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-xs text-gray-600">배경색</span>
                  <input type="color"
                    value={chipColors[colorPicker.key]?.bg ?? '#ffffff'}
                    onChange={e => updateChipColor(colorPicker.key, 'bg', e.target.value)}
                    className="w-9 h-7 rounded cursor-pointer p-0.5 border border-gray-200"
                  />
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-xs text-gray-600">테두리색</span>
                  <input type="color"
                    value={chipColors[colorPicker.key]?.border ?? '#e5e7eb'}
                    onChange={e => updateChipColor(colorPicker.key, 'border', e.target.value)}
                    className="w-9 h-7 rounded cursor-pointer p-0.5 border border-gray-200"
                  />
                </div>
              </>
            )}
            {(colorPicker.type === 'grade' || colorPicker.type === 'calib') && (
              <div className="flex items-center justify-between">
                <span className="text-xs text-gray-600">글씨색</span>
                <input type="color"
                  value={chipColors[colorPicker.key]?.text ?? '#374151'}
                  onChange={e => updateChipColor(colorPicker.key, 'text', e.target.value)}
                  className="w-9 h-7 rounded cursor-pointer p-0.5 border border-gray-200"
                />
              </div>
            )}
          </div>

          <button
            onClick={() => {
              const defaults = DEFAULT_CHIP_COLORS[colorPicker.key];
              setChipColors(prev => {
                const next = { ...prev, [colorPicker.key]: { ...defaults } };
                try { localStorage.setItem('em-chip-colors', JSON.stringify(next)); } catch {}
                return next;
              });
            }}
            className="w-full mt-3 text-xs text-gray-500 bg-gray-100 hover:bg-gray-200 rounded-lg py-1.5 transition-colors"
          >기본값으로 되돌리기</button>
        </div>
      )}

      {/* 순서/그룹 · 측정주기 관리 팝업 */}
      {showOrderManager && (
        <OrderGroupManager
          scope="monitoring"
          zones={zones}
          groups={groups}
          holidayDefs={holidayDefs}
          onClose={() => setShowOrderManager(false)}
          onSaved={(updatedZones, updatedGroups) => {
            // 일정 관리(OrderGroupManager)는 자체적으로 즉시 저장하므로, 여기서 바뀐
            // 구역은 초안 기준선(savedSnapshotRef)도 함께 갱신한다. 건드리지 않은 구역은
            // 기존 기준선을 유지해 "월별 모니터링 일정"의 미저장 초안이 사라지지 않게 한다.
            if (savedSnapshotRef.current) {
              const prevById = new Map(zones.map(z => [z.id, z]));
              const snapById = new Map(savedSnapshotRef.current.zones.map(z => [z.id, z]));
              const nextSnapZones = updatedZones.map(z => (prevById.get(z.id) !== z ? z : (snapById.get(z.id) || z)));
              savedSnapshotRef.current = { ...savedSnapshotRef.current, zones: nextSnapZones };
            }
            setZones(updatedZones);
            setGroups(updatedGroups);
          }}
        />
      )}


      {zoneMenu && (() => {
        const zone = zones.find(z => z.id === zoneMenu.zoneId);
        if (!zone) return null;
        const spec = zoneSpec(zone);
        const isMonthly = zoneMenu.type === 'monthly';
        const startDow = zone.schedule_start ? new Date(zone.schedule_start + 'T00:00:00').getDay() : -1;
        const rule = zone.monthly_weekday_rule;
        return (
          <>
            <div className="fixed inset-0 z-[300]" onClick={() => setZoneMenu(null)} onContextMenu={e => { e.preventDefault(); setZoneMenu(null); }} />
            <div className="fixed z-[301] w-[18rem] bg-white border border-gray-200 rounded-xl shadow-2xl p-3 text-sm" style={{ left: zoneMenu.x, top: zoneMenu.y }} onClick={e => e.stopPropagation()}>
              <p className="font-bold text-gray-800 truncate">{zone.name} <span className="text-xs font-semibold text-indigo-600">[{zone.grade}]</span> <span className="text-xs font-normal text-gray-400">{zoneMenu.num}회차</span></p>
              <p className="text-[11px] text-gray-500 mb-2">주기: {describeSpec(spec) || '—'}</p>

              {isMonthly ? (
                <>
                  <div className="flex gap-1 mb-2">
                    {[['nth', '📅 N번째 요일'], ['day', '🗓 매월 N일']].map(([k, l]) => (
                      <button key={k} type="button" onClick={() => setZoneMenu(m => ({ ...m, mode: k }))}
                        className={`flex-1 py-1 text-[11px] font-semibold rounded-lg border ${zoneMenu.mode === k ? 'bg-indigo-600 text-white border-indigo-600' : 'border-gray-200 text-gray-600 hover:bg-gray-50'}`}>{l}</button>
                    ))}
                  </div>
                  {zoneMenu.mode === 'nth' ? (
                    <>
                      <div className="flex items-center gap-1 mb-1.5">
                        {[1, 2, 3, 4, 5].map(n => (
                          <button key={n} type="button" onClick={() => setZoneMenu(m => ({ ...m, nth: m.nth === n ? null : n }))} title={zoneMenu.nth === n ? '다시 누르면 선택 해제(요일만 지정)' : undefined}
                            className={`px-1.5 py-0.5 text-[11px] rounded border ${zoneMenu.nth === n ? 'bg-indigo-600 text-white border-indigo-600' : 'border-gray-200 text-gray-600 hover:bg-gray-50'}`}>{n === 5 ? '마지막' : `${n}번째`}</button>
                        ))}
                      </div>
                      <div className="grid grid-cols-7 gap-1 mb-1">
                        {[1, 2, 3, 4, 5, 6, 0].map(dw => {
                          const on = rule && rule.dow === dw && (rule.nth || null) === zoneMenu.nth;
                          return (
                            <button key={dw} type="button" onClick={() => setZoneMonthlyRule(zone, zoneMenu.nth, dw)}
                              className={`py-1 rounded text-xs font-semibold border ${on ? 'bg-blue-600 text-white border-blue-600' : dw === 0 ? 'text-red-500 border-gray-200 hover:bg-red-50' : dw === 6 ? 'text-blue-500 border-gray-200 hover:bg-blue-50' : 'text-gray-700 border-gray-200 hover:bg-gray-50'}`}>{DOW_KR_FULL[dw]}</button>
                          );
                        })}
                      </div>
                      <p className="text-[10px] text-gray-400 mb-1">{zoneMenu.nth ? '몇 번째 주를 다시 누르면 선택이 풀려 요일만 지정합니다.' : '주를 고르지 않으면 원래 날짜에서 가장 가까운 그 요일로 잡힙니다.'}</p>
                      {rule && <button type="button" onClick={() => setZoneMonthlyRule(zone, null, null)} className="text-[11px] text-gray-500 hover:text-red-500">요일 규칙 해제 (현재 매월 {rule.nth === 5 ? '마지막 ' : rule.nth ? `${rule.nth}번째 ` : ''}{DOW_KR_FULL[rule.dow]}요일)</button>}
                    </>
                  ) : (
                    <>
                      <div className="grid grid-cols-7 gap-1 mb-1">
                        {[...Array.from({ length: 31 }, (_, i) => i + 1), 'last'].map(dd => {
                          const on = zone.monthly_day_rule && zone.monthly_day_rule.day === dd;
                          return (
                            <button key={dd} type="button" onClick={() => setZoneMonthDay(zone, dd)}
                              className={`py-1 rounded text-[11px] font-semibold border ${dd === 'last' ? 'col-span-4' : ''} ${on ? 'bg-blue-600 text-white border-blue-600' : 'text-gray-700 border-gray-200 hover:bg-gray-50'}`}>{dd === 'last' ? '말일' : dd}</button>
                          );
                        })}
                      </div>
                      {zone.monthly_day_rule && <button type="button" onClick={() => setZoneMonthDay(zone, null)} className="text-[11px] text-gray-500 hover:text-red-500">날짜 규칙 해제 (현재 매월 {zone.monthly_day_rule.day === 'last' ? '말일' : `${zone.monthly_day_rule.day}일`})</button>}
                      <p className="text-[10px] text-gray-400">그 날이 휴일·주말이면 같은 달의 한가한 근무일로 옮겨집니다.</p>
                    </>
                  )}
                </>
              ) : (
                <>
                  <p className="text-[11px] font-semibold text-gray-500 mb-1">📅 측정 요일 (매주 같은 요일)</p>
                  <div className="grid grid-cols-7 gap-1 mb-1">
                    {[1, 2, 3, 4, 5, 6, 0].map(dw => (
                      <button key={dw} type="button" onClick={() => setZoneWeekday(zone, dw)}
                        className={`py-1 rounded text-xs font-semibold border ${startDow === dw ? 'bg-blue-600 text-white border-blue-600' : dw === 0 ? 'text-red-500 border-gray-200 hover:bg-red-50' : dw === 6 ? 'text-blue-500 border-gray-200 hover:bg-blue-50' : 'text-gray-700 border-gray-200 hover:bg-gray-50'}`}>{DOW_KR_FULL[dw]}</button>
                    ))}
                  </div>
                  <p className="text-[10px] text-gray-400 mb-1">시작일을 같은 주의 그 요일로 옮겨 이후 회차가 모두 그 요일에 잡힙니다(수동으로 옮긴 회차는 초기화).</p>
                </>
              )}
              <p className="text-[10px] text-amber-600 mt-2">변경은 "일정 저장하기"를 눌러야 반영됩니다.</p>
            </div>
          </>
        );
      })()}

      {initLoadError && (
        <div className="flex items-center gap-3 px-4 py-2.5 rounded-lg border border-red-200 bg-red-50 text-sm text-red-700">
          ⚠ 일정 데이터를 불러오지 못했습니다.
          <button type="button" onClick={() => window.location.reload()} className="px-3 py-1 text-xs font-semibold text-white bg-red-500 rounded hover:bg-red-600">다시 불러오기</button>
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3">
          <h1 className="text-2xl font-bold text-gray-900">월별 모니터링 일정</h1>
          {totalMonthSchedule > 0 && (
            <span className="text-xs bg-blue-100 text-blue-700 px-2.5 py-1 rounded-full font-medium">
              이번달 {totalMonthSchedule}건 측정 예정
            </span>
          )}
          {changeLog.length > 0 && (
            <span className="text-xs bg-amber-100 text-amber-700 px-2.5 py-1 rounded-full font-medium">
              미저장 변경 {changeLog.length}건
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {adminUnlocked && (
            <>
              <button
                onClick={handleRevertDraft}
                disabled={changeLog.length === 0}
                title="마지막 저장 상태로 되돌리기"
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border border-gray-200 bg-white text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                ↩ 되돌리기
              </button>
              <button
                onClick={handleSaveSchedule}
                disabled={changeLog.length === 0 || savingSchedule}
                title="변경된 일정을 저장"
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                {savingSchedule ? '저장 중…' : '💾 일정 저장하기'}
              </button>
            </>
          )}
          <button
            onClick={() => {
              // 다른 곳(동기화 알람 등)에서 기록된 내역까지 최신으로 보기 위해 다시 읽어온다.
              try { setChangeHistory(JSON.parse(localStorage.getItem(CHANGE_HISTORY_KEY)) || []); } catch { /* ignore */ }
              setShowChangeHistory(true);
            }}
            title="지난 일정변경 알람 내역 확인"
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border border-gray-200 bg-white text-gray-600 hover:bg-gray-50 transition-colors"
          >
            🔔 알람 내역
          </button>
          {/* 내 담당 일정 — 로그인했고 이번 달 배정분이 있을 때만 보인다.
              끄면 전체가 보이되 내 담당은 👤 표식과 테두리로 계속 구분된다. */}
          {myName && myMonthStats.total > 0 && (
            <button
              onClick={() => setOnlyMine(v => !v)}
              title={onlyMine ? '전체 일정 보기' : '내가 담당인 일정만 보기'}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border transition-colors ${
                onlyMine ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
              }`}
            >
              👤 내 담당 {myMonthStats.total}건
              <span className={`text-xs ${onlyMine ? 'text-indigo-100' : 'text-gray-400'}`}>
                (남음 {myMonthStats.left})
              </span>
            </button>
          )}
          <div className="flex rounded-xl border border-gray-200 overflow-hidden bg-white text-sm">
            <button onClick={() => setViewMode('calendar')} className={`px-3 py-1.5 font-medium ${viewMode === 'calendar' ? 'bg-blue-600 text-white' : 'text-gray-500 hover:bg-gray-50'}`}>📅 달력</button>
            <button onClick={() => setViewMode('table')} className={`px-3 py-1.5 font-medium ${viewMode === 'table' ? 'bg-blue-600 text-white' : 'text-gray-500 hover:bg-gray-50'}`}>☰ 표</button>
          </div>
          <div className="relative">
            <div className="flex rounded-xl border border-gray-200 overflow-hidden bg-white text-sm">
              <button
                onClick={() => setShowPrintScale(true)}
                title={`${viewMode === 'table'
                  ? '이번 달 일정 표를 세로 PDF로 열기 (뷰어에서 인쇄하면 세로로 출력)'
                  : '이번 달 일정을 가로 PDF로 열기 (뷰어에서 인쇄하면 항상 가로로 출력)'} · 단축키 Ctrl+P (설정 창에서 한 번 더 누르면 바로 인쇄)`}
                className="flex items-center gap-1.5 px-3 py-1.5 font-medium text-gray-600 hover:bg-gray-50 transition-colors"
              >
                🖨 인쇄({viewMode === 'table' ? '세로' : '가로'} PDF)
              </button>
            </div>
            {showPrintScale && (
              <div className="fixed inset-0 z-[400] flex items-center justify-center bg-black/50" onClick={() => setShowPrintScale(false)}>
                <div className="bg-white border border-gray-200 rounded-2xl shadow-2xl p-4 max-h-[92vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-sm font-semibold text-gray-700">🖨 인쇄 설정</p>
                    <button onClick={() => setShowPrintScale(false)} className="text-gray-400 hover:text-gray-700 text-lg leading-none">✕</button>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-1 mb-2 pb-2 border-b border-gray-100">
                    <label className="flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer select-none">
                      <input type="checkbox" checked={printShowGrade} onChange={e => setPrintShowGrade(e.target.checked)} />
                      등급 버튼 표시 (P1·P2·P3·유지)
                    </label>
                    <label className="flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer select-none">
                      <input type="checkbox" checked={printShowRound} onChange={e => setPrintShowRound(e.target.checked)} />
                      일정 뒤 회차 표시 ([1/12])
                    </label>
                    <label className="flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer select-none" title="달력에 기록한 연장 시간·연차/오전/오후 배지 (이 PC에만 저장된 기록)">
                      <input type="checkbox" checked={printShowOt} onChange={e => setPrintShowOt(e.target.checked)} />
                      근무시간 표시 (조출·연장·특근·휴가)
                    </label>
                    <label className="flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer select-none">
                      <input type="checkbox" checked={printShowLegend} onChange={e => setPrintShowLegend(e.target.checked)} />
                      범례 표시
                    </label>
                    <label className="flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer select-none" title="완료된 일정의 취소선·흐리게 표시와 표의 완료 배지">
                      <input type="checkbox" checked={printShowDone} onChange={e => setPrintShowDone(e.target.checked)} />
                      완료 표시
                    </label>
                  </div>
                  <label className="flex items-center gap-1.5 text-xs text-gray-600 mb-1.5 cursor-pointer select-none">
                    <input type="radio" checked={printScaleMode === 'auto'} onChange={() => setPrintScaleMode('auto')} />
                    자동 맞춤 (기본 — 한 페이지에 맞게 글씨 크기 자동 조절)
                  </label>
                  <label className="flex items-center gap-1.5 text-xs text-gray-600 cursor-pointer select-none">
                    <input type="radio" checked={printScaleMode === 'manual'} onChange={() => setPrintScaleMode('manual')} />
                    수동 배율 (글씨·버튼·가로·높이를 각각 조절)
                  </label>
                  {printScaleMode === 'manual' && (
                    <div className="pl-5 mt-1.5 space-y-1" style={{ width: viewMode !== 'table' ? PRINT_PREVIEW_BOX_W : 300 }}>
                      {[
                        ...(viewMode !== 'table' ? [
                          ['글씨 배율', printScalePercent, setPrintScalePercent, 50, 150, '칸 안의 모든 글씨 크기'],
                          ['버튼 배율', printButtonPercent, setPrintButtonPercent, 50, 200, '일정 박스·단계 버튼·포인트 칩·날짜 원'],
                        ] : []),
                        viewMode === 'table'
                          ? ['표 크기', printZoomPercent, setPrintZoomPercent, 50, 150, '표 전체 크기']
                          : ['가로 비율', printCellPercent, setPrintCellPercent, 30, 150, '달력 전체 크기는 A4에 고정, 토·일 칸의 폭을 평일 칸 대비 몇 %로 할지(작게 하면 평일 칸이 넓어짐)'],
                        ...(viewMode !== 'table' ? [['높이 배율', printHeightPercent, setPrintHeightPercent, 0, 100, '달력 전체 높이는 A4에 고정, 일정이 많은 주를 더 높게(0% = 모든 주 같은 높이, 100% = 일정 수에 비례)']] : []),
                      ].map(([label, value, setter, min, max, hint]) => (
                        <div key={label} className="flex items-center gap-2" title={hint}>
                          <span className="text-xs text-gray-600 w-20 shrink-0">{label}</span>
                          <input type="range" min={min} max={max} step="5" value={value}
                            onChange={e => setter(parseInt(e.target.value))}
                            className="flex-1" />
                          <span className="text-xs font-semibold text-gray-700 w-10 text-right">{value}%</span>
                        </div>
                      ))}
                      <button
                        onClick={() => { setPrintScalePercent(100); setPrintButtonPercent(100); setPrintCellPercent(100); setPrintHeightPercent(0); setPrintZoomPercent(100); }}
                        className="text-[11px] text-gray-500 hover:text-gray-800 underline"
                      >모두 기본값으로 초기화</button>
                    </div>
                  )}
                  <div className="mt-2">
                    {viewMode !== 'table' ? (
                      <>
                        <p className="text-[11px] text-gray-400 mb-1">
                          미리보기 — {printScaleMode === 'auto' ? '자동 맞춤이 계산한 글씨 크기로 보입니다' : '글씨가 잘려 보이면 배율을 낮추세요'}
                        </p>
                        <div className="border border-gray-200 rounded-lg overflow-hidden bg-white mx-auto"
                          style={{ width: PRINT_PREVIEW_BOX_W, height: PRINT_PREVIEW_BOX_W * (PRINT_PREVIEW_H / PRINT_PREVIEW_W) }}>
                          <div ref={printPreviewRef} className="print-portal print-preview-box"
                            style={{
                              display: 'block', width: PRINT_PREVIEW_W, height: PRINT_PREVIEW_H,
                              transform: `scale(${PRINT_PREVIEW_BOX_W / PRINT_PREVIEW_W})`, transformOrigin: 'top left',
                              pointerEvents: 'none',
                            }} />
                        </div>
                      </>
                    ) : (
                      <>
                        <p className="text-[11px] text-gray-400 mb-1">미리보기 — 표 전체(A4 세로). 붉은 점선은 페이지 경계(대략)이며 스크롤해서 전부 볼 수 있습니다</p>
                        <div className="border border-gray-200 rounded-lg overflow-y-auto bg-gray-100 mx-auto" style={{ width: TABLE_PREVIEW_BOX_W, maxHeight: '58vh' }}>
                          <div style={{ zoom: TABLE_PREVIEW_BOX_W / TABLE_PREVIEW_W, position: 'relative', width: TABLE_PREVIEW_W, background: '#fff' }}>
                            <div ref={printPreviewRef} className="print-portal print-preview-box"
                              style={{ display: 'block', width: TABLE_PREVIEW_W, pointerEvents: 'none' }} />
                            <div style={{
                              position: 'absolute', inset: 0, pointerEvents: 'none',
                              backgroundImage: 'linear-gradient(to bottom, transparent calc(100% - 2px), #f87171 calc(100% - 2px))',
                              backgroundSize: `100% ${TABLE_PREVIEW_PAGE_H}px`,
                            }} />
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                  <div className="flex justify-end gap-2 mt-3 pt-3 border-t border-gray-100">
                    <button onClick={() => setShowPrintScale(false)}
                      className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">취소</button>
                    <button onClick={() => { setShowPrintScale(false); handlePrint(); }}
                      className="px-4 py-2 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700">
                      🖨 인쇄({viewMode === 'table' ? '세로' : '가로'} PDF) <span className="ml-1 text-[11px] font-normal text-blue-100">Ctrl+P</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
          <button
            onClick={handleExportExcel}
            title="이번 달 일정을 엑셀 표 서식(표 스타일 보통 16)으로 저장"
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border border-gray-200 bg-white text-gray-600 hover:bg-gray-50 transition-colors"
          >
            📊 엑셀로 내보내기
          </button>
          <button
            onClick={() => { if (requireAdmin()) setOptimizePopup(true); }}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border transition-colors ${adminUnlocked ? 'text-indigo-600 bg-indigo-50 border-indigo-200 hover:bg-indigo-100' : 'text-gray-400 bg-gray-50 border-gray-200 cursor-not-allowed'}`}
          >
            ⚖ 일정 최적화
          </button>
          <button
            onClick={openOrderManagerPopup}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border transition-colors ${adminUnlocked ? 'text-gray-600 bg-white border-gray-200 hover:bg-gray-50' : 'text-gray-400 bg-gray-50 border-gray-200 cursor-not-allowed'}`}
          >
            🗂 일정 관리
          </button>
          {/* 주 시작 요일·공휴일 관리는 일정 자체를 편집하는 게 아니라 달력 표시 기준을
              맞추는 설정이라, 로그인(관리자 잠금) 없이도 누구나 열고 바꿀 수 있게 둔다. */}
          <button
            onClick={() => setCalSettingsPopup(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border transition-colors text-gray-600 bg-white border-gray-200 hover:bg-gray-50"
          >
            🗓 달력 설정
          </button>
        </div>
      </div>

      <div className="flex gap-5">
        {/* Calendar */}
        <div ref={printAreaRef} className={`flex-1 bg-white rounded-xl border border-gray-200 overflow-hidden min-w-0 print-area ${viewMode === 'calendar' && (focusOn || flashTarget) ? `cal-focus ${focusOn ? '' : 'cal-focus-flash'}` : ''} ${showDoneMarks ? '' : 'hide-done-marks'} ${narrowWeekend ? (weekStart === 'mon' ? 'narrow-weekend-mon' : 'narrow-weekend-sun') : ''}`}>
          {/* 년/월 표시 + 이전/다음 (달력 테두리 안, 인쇄 시에도 표시) + 우측에 모니터링/교정/AHU
              요약(클릭하면 각각 팝업)을 함께 배치해 별도 줄 없이 한 줄로 보여준다. 요약은
              인쇄 대상이 아니므로 print:hidden. */}
          {/* 3열 그리드로 배치해 왼쪽/오른쪽 칩 너비가 서로 달라도 가운데 열(년/월)이
              항상 행의 정중앙에 오도록 한다 — flex justify-between은 양쪽 내용 너비가
              다르면 가운데 글자가 가운데에서 밀려 보인다. */}
          <div className="cal-monthbar grid grid-cols-[1fr_auto_1fr] items-center gap-3 px-4 py-3 border-b border-gray-100">
            <div className="print:hidden flex items-center gap-2 flex-wrap justify-start">
              <button type="button" onClick={() => setShowMonPopup(true)}
                title="클릭하면 모니터링 현황 목록이 열립니다"
                className="w-36 px-3 py-1.5 rounded-lg border border-gray-200 hover:bg-gray-50 transition-colors text-left">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-xs text-gray-600 whitespace-nowrap">모니터링 {monthDoneRows.length}/{countedRows.length}</span>
                  <span className={`text-xs font-bold ${monCompleteRate === 100 ? 'text-green-600' : 'text-blue-600'}`}>{monCompleteRate}%</span>
                </div>
                <div className="mt-1 w-full h-2 rounded-full bg-gray-100 overflow-hidden">
                  <div className={`h-2 rounded-full transition-all ${monCompleteRate === 100 ? 'bg-green-500' : 'bg-blue-500'}`}
                    style={{ width: `${monCompleteRate}%` }} />
                </div>
              </button>
              {viewMode === 'calendar' && (
                <div className="flex flex-col gap-1 w-[5.6rem]">
                  {[['start', '시작 일정', startCount, 'bg-emerald-50 text-emerald-700 border-emerald-300', 'border-l-emerald-500'], ['end', '끝나는 일정', endCount, 'bg-red-50 text-red-700 border-red-300', 'border-l-red-500']].map(([k, label, n, on, bar]) => (
                    <button key={k} type="button" onClick={() => setFocus(f => ({ ...f, [k]: !f[k] }))}
                      title={focus[k] ? '누르면 이 강조를 끕니다' : `이번 달 ${k === 'start' ? '시작하는(첫 측정)' : '끝나는(마지막 측정)'} 일정을 강조하고 나머지는 흐리게 합니다 — 시작·끝나는 일정을 함께 켤 수도 있습니다`}
                      className={`flex items-center justify-between gap-1 whitespace-nowrap pl-1.5 pr-2 py-0.5 text-[10px] font-semibold rounded border border-l-[3px] transition-colors ${bar} ${focus[k] ? on : 'bg-white text-gray-500 border-gray-200 hover:bg-gray-50'}`}>
                      <span>{label}</span><span className="tabular-nums">{n}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="relative flex items-center justify-center gap-4">
              {/* 보기 설정 버튼 — 월 이동 ‹ 의 왼쪽에 붙여 두되(absolute), 년/월은 계속 정중앙에 있도록 흐름에서는 뺀다 */}
              <div className="print:hidden absolute right-full mr-3 top-1/2 -translate-y-1/2 flex flex-row items-center gap-1">
                {viewMode === 'calendar' && (
                  <button
                    onClick={() => setNarrowWeekend(v => !v)}
                    title={narrowWeekend ? '주말(토·일) 칸이 평일의 절반 폭입니다 — 누르면 같은 폭으로' : '토·일 칸 폭을 절반으로 줄여 평일 칸을 넓게 봅니다'}
                    className={`whitespace-nowrap px-1.5 py-1 text-[11px] font-medium rounded-lg border transition-colors ${
                      narrowWeekend ? 'bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100' : 'bg-white text-gray-400 border-gray-200 hover:bg-gray-50'
                    }`}
                  >↔ 주말폭</button>
                )}
                {viewMode === 'calendar' && (
                  <button onClick={toggleSidePopup}
                    title={sidePopup ? '팝업 모드: 날짜를 누르면 그날 일정이 팝업으로 뜹니다 — 누르면 오른쪽 사이드바를 다시 펼칩니다' : '오른쪽 사이드바를 접고 달력을 넓게 봅니다(날짜를 누르면 팝업으로 표시)'}
                    className={`whitespace-nowrap px-1.5 py-1 text-[11px] font-medium rounded-lg border transition-colors ${
                      sidePopup ? 'bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100' : 'bg-white text-gray-400 border-gray-200 hover:bg-gray-50'
                    }`}
                  >{sidePopup ? '◨ 팝업' : '▣ 사이드바'}</button>
                )}
                <button
                  onClick={() => setShowDoneMarks(v => !v)}
                  title={showDoneMarks ? '완료된 일정의 취소선·흐림 표시를 끕니다' : '완료된 일정을 취소선·흐림으로 표시합니다'}
                  className={`whitespace-nowrap px-1.5 py-1 text-[11px] font-medium rounded-lg border transition-colors ${
                    showDoneMarks ? 'bg-green-50 text-green-700 border-green-200 hover:bg-green-100' : 'bg-white text-gray-400 border-gray-200 hover:bg-gray-50'
                  }`}
                >✓ 완료표시</button>
              </div>
              <button onClick={prevMonth}
                onDragEnter={() => armFlip(-1)} onDragOver={e => { if (chipDraggingRef.current) e.preventDefault(); }}
                onDragLeave={clearFlip} onDrop={e => { e.preventDefault(); endChipDrag(); }}
                title={chipDragging ? "잠시 올려두면 달이 넘어갑니다" : undefined}
                className={`print:hidden p-1.5 rounded-lg hover:bg-gray-100 text-gray-500 hover:text-gray-800 transition-colors text-xl leading-none ${chipDragging ? "bg-blue-100 ring-2 ring-blue-400 text-blue-600 animate-pulse" : ""}`}>‹</button>
              {/* 연·월을 누르면 연도·월을 바로 고르는 창 */}
              <div className="relative">
                <button type="button" onClick={() => setYmPick(p => (p == null ? year : null))} title="눌러서 연도·월 선택"
                  className="text-2xl font-bold text-gray-900 min-w-[160px] text-center rounded-lg px-2 hover:bg-gray-100 transition-colors">{year}년 {MONTH_KR[month - 1]}</button>
                {ymPick != null && (
                  <>
                    <div className="fixed inset-0 z-[60] print:hidden" onClick={() => setYmPick(null)} />
                    <div className="absolute left-1/2 -translate-x-1/2 top-full mt-2 z-[61] w-64 bg-white border border-gray-200 rounded-xl shadow-xl p-3 print:hidden">
                      <div className="flex items-center justify-between mb-2">
                        <button type="button" onClick={() => setYmPick(y => y - 1)} className="w-8 h-8 rounded-lg hover:bg-gray-100 text-gray-500 text-lg leading-none">‹</button>
                        <span className="text-base font-bold text-gray-800">{ymPick}년</span>
                        <button type="button" onClick={() => setYmPick(y => y + 1)} className="w-8 h-8 rounded-lg hover:bg-gray-100 text-gray-500 text-lg leading-none">›</button>
                      </div>
                      <div className="grid grid-cols-4 gap-1.5">
                        {Array.from({ length: 12 }, (_, i) => i + 1).map(m => {
                          const cur = ymPick === year && m === month;
                          const isNow = ymPick === today.getFullYear() && m === today.getMonth() + 1;
                          return (
                            <button key={m} type="button" onClick={() => pickYearMonth(ymPick, m)}
                              className={`py-2 rounded-lg text-sm font-medium border ${cur ? 'bg-blue-600 text-white border-blue-600' : isNow ? 'border-blue-300 text-blue-700 hover:bg-blue-50' : 'border-transparent text-gray-700 hover:bg-gray-100'}`}>{m}월</button>
                          );
                        })}
                      </div>
                      <button type="button" onClick={() => pickYearMonth(today.getFullYear(), today.getMonth() + 1)}
                        className="mt-2 w-full py-1.5 text-xs font-medium text-blue-600 border border-blue-200 rounded-lg hover:bg-blue-50">이번 달로</button>
                    </div>
                  </>
                )}
              </div>
              <button onClick={nextMonth}
                onDragEnter={() => armFlip(1)} onDragOver={e => { if (chipDraggingRef.current) e.preventDefault(); }}
                onDragLeave={clearFlip} onDrop={e => { e.preventDefault(); endChipDrag(); }}
                title={chipDragging ? "잠시 올려두면 달이 넘어갑니다" : undefined}
                className={`print:hidden p-1.5 rounded-lg hover:bg-gray-100 text-gray-500 hover:text-gray-800 transition-colors text-xl leading-none ${chipDragging ? "bg-blue-100 ring-2 ring-blue-400 text-blue-600 animate-pulse" : ""}`}>›</button>
            </div>
            <div className="print:hidden flex items-center gap-1.5 flex-wrap justify-end">
              {/* 이번 달 조출·연장 합계 — 이 PC에 기록한 값 */}
              {/* mr-auto: 두 칩은 이 칸의 왼쪽에 붙이고 교정예정·AHU 칩은 오른쪽에 둔다(줄이 넘어가도 왼쪽 정렬) */}
              <div className="mr-auto flex items-center gap-1.5">
                <span title="이번 달 조출 시간 합계 (이 PC에만 저장된 기록)" className="px-2 py-1 rounded-full border border-sky-200 bg-sky-50 text-[11px] text-sky-700 whitespace-nowrap">
                  조출 <b className="font-bold">{otTotals.early}h</b>
                </span>
                <span title="이번 달 연장 시간 합계 (이 PC에만 저장된 기록)" className="px-2 py-1 rounded-full border border-amber-200 bg-amber-50 text-[11px] text-amber-700 whitespace-nowrap">
                  연장 <b className="font-bold">{otTotals.hours}h</b>
                </span>
              </div>
              <button type="button" onClick={() => setShowCalibPopup(true)}
                className="flex items-center gap-1.5 pl-1 pr-2.5 py-1 rounded-full border border-gray-200 hover:bg-gray-50 transition-colors">
                <span className={`w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold ${
                  calibThisMonthCount > 0 ? 'bg-orange-100 text-orange-600' : 'bg-gray-100 text-gray-400'
                }`}>{calibThisMonthCount}</span>
                <span className="text-xs text-gray-600 whitespace-nowrap">교정예정 {calibThisMonthCount}건</span>
              </button>
              <div className="flex items-center gap-1.5 pl-1 pr-2.5 py-1 rounded-full border border-gray-200">
                <span className={`w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold ${
                  currentMonthAhuTasks.length > 0 ? 'bg-purple-100 text-purple-600' : 'bg-gray-100 text-gray-400'
                }`}>{currentMonthAhuTasks.filter(t => t.done).length}/{currentMonthAhuTasks.length}</span>
                <span className="text-xs text-gray-600 whitespace-nowrap">AHU 완료/예정</span>
              </div>
            </div>
          </div>
          {viewMode === 'table' ? (
            <ScheduleTable rows={visibleTableRows} completions={completions} assignees={assignees}
              adminUnlocked={adminUnlocked} memberNames={memberNames} onAssign={assignSchedule}
              year={year} month={month}
              getChipStyle={getChipStyle} gradeBtnColor={gradeBtnColor}
              onToggleDone={(zone, m) => { if (requireAdmin()) openCompletion({ zoneId: zone.id, zoneName: zone.name, grade: zone.grade, num: m.num, dateStr: format(m.date, 'yyyy-MM-dd'), isCompleted: completions.has(`${zone.id}_${m.num}`) }); }}
            />
          ) : (
          <>
          {/* Day-of-week header */}
          <div className="cal-dow grid grid-cols-7 border-b border-gray-100">
            {dowOrder.map(d => (
              <div key={d} className={`py-2.5 text-center text-xs font-semibold ${
                d === 0 ? 'bg-red-50 text-red-600' : d === 6 ? 'bg-blue-50 text-blue-600' : 'bg-gray-50 text-gray-600'
              }`}>{DOW_LABELS[d]}</div>
            ))}
          </div>

          {loading ? (
            <div className="flex items-center justify-center h-48">
              <div className="w-6 h-6 border-3 border-blue-500 border-t-transparent rounded-full animate-spin" />
            </div>
          ) : (
            <div className="cal-grid grid grid-cols-7">
              {grid.map((cell, idx) => {
                const { day, isOther } = cell;
                const dateStr = `${cell.year}-${String(cell.month).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
                const calibEvts = calibByDate[dateStr] || [];
                const schedEvts = visibleScheduleByDate[dateStr] || [];
                const tempEvts = tempByDate[dateStr] || [];

                const isToday = !isOther && isCurrentMonth && day === todayDate;
                const isSelected = dateStr === selectedDay;
                const isDragOver = dragOverDay === dateStr;
                const dow = new Date(dateStr + 'T00:00:00').getDay();

                // 비통합(공조·용수 등)은 유형별 합산, 통합(질소·압축 대분류)은 대분류별 float 합산
                const catPts = { nonComb: { s:0, f:0, l:0, p:0 }, combined: {} };
                schedEvts.forEach(({ zone }) => {
                  const s=zone.points_surface||0, f=zone.points_float||0, l=zone.points_fall||0, p=zone.points_particle||0;
                  if (isCombinedCat(zone.category, scheduleConfig)) {
                    const major = getMajorCat(zone.category, scheduleConfig);
                    catPts.combined[major] = (catPts.combined[major] || 0) + f;
                  } else {
                    catPts.nonComb.s+=s; catPts.nonComb.f+=f; catPts.nonComb.l+=l; catPts.nonComb.p+=p;
                  }
                });
                // 임시일정의 포인트도 따로 "임" 칩을 만들지 않고 부유균·낙하균·표면균·부유입자 합계에 그대로 합친다.
                tempEvts.forEach(e => {
                  catPts.nonComb.s += e.points_surface || 0; catPts.nonComb.f += e.points_float || 0;
                  catPts.nonComb.l += e.points_fall || 0; catPts.nonComb.p += e.points_particle || 0;
                });
                const combTotal = Object.values(catPts.combined).reduce((a,b)=>a+b,0);
                const hasPts = catPts.nonComb.s+catPts.nonComb.f+catPts.nonComb.l+catPts.nonComb.p+combTotal > 0;
                const nextCellData = grid[idx + 1];
                const belowCellData = grid[idx + 7];
                const boundaryRight = (isOther && nextCellData && !nextCellData.isOther)
                                   || (!isOther && nextCellData?.isOther);
                const boundaryBottom = (isOther && belowCellData && !belowCellData.isOther)
                                    || (!isOther && belowCellData?.isOther);
                const isHol = !isOther && !!holidays[dateStr];
                const isBlocked = !isOther && blockedDates.has(dateStr);

                return (
                  <div
                    key={idx}
                    onClick={() => {
                      // 팝업 모드: 닫아 둔 선택 날짜를 다시 누르면 팝업을 다시 연다
                      if (sidePopup && viewMode === 'calendar' && dateStr === selectedDay && popupClosedFor === dateStr) { setPopupClosedFor(null); return; }
                      setSelectedDay(dateStr === selectedDay ? null : dateStr);
                    }}
                    onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setDragOverDay(dateStr); }}
                    onDragLeave={(e) => {
                      if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget)) setDragOverDay(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragOverDay(null);
                      try {
                        const data = JSON.parse(e.dataTransfer.getData('text/plain'));
                        if (data.zoneId !== undefined) handleDropOnDay(dateStr, data);
                        else if (data.tempId !== undefined) moveTempSchedule(data.tempId, dateStr);
                      } catch {}
                    }}
                    className={`cal-day group min-h-28 p-1.5 cursor-pointer transition-colors
                      ${boundaryRight ? 'border-r-2 border-r-gray-500' : 'border-r border-r-gray-300'}
                      ${boundaryBottom ? 'border-b-2 border-b-gray-500' : 'border-b border-b-gray-300'}
                      ${isDragOver ? 'bg-blue-100 ring-2 ring-inset ring-blue-400' :
                        isOther ? 'bg-gray-100/90' :
                        isSelected ? `ring-2 ring-inset ring-blue-600 z-[1] ${dow === 6 ? 'bg-blue-100' : (dow === 0 || isHol) ? 'bg-red-100' : 'bg-sky-100'}` :
                        isToday ? 'bg-blue-50/50' :
                        dow === 6 ? 'bg-blue-50/60' :
                        (dow === 0 || isHol) ? 'bg-red-50/60' :
                        'hover:bg-gray-50'
                      }`}
                  >
                    {(() => {
                      const dateNumClass = `text-xs font-semibold w-6 h-6 flex items-center justify-center rounded-full shrink-0 ${
                        isOther ? 'text-gray-300' :
                        isToday ? 'bg-blue-600 text-white' :
                        (dow === 0 || isHol) ? 'text-red-500' :
                        dow === 6 ? 'text-blue-500' : 'text-gray-700'
                      }`;
                      const majorAbbr = { '질소가스': '질소', '압축공기': '압축', '용수': '용' };
                      const majorChipCls = { '질소가스': 'bg-purple-100 text-purple-700', '압축공기': 'bg-yellow-100 text-yellow-700', '용수': 'bg-teal-100 text-teal-700' };
                      // 포인트 칩은 두 행: 1행 부·낙·표·입자(+임시), 2행 질소·압축(·용수). 2행 칩이 있으면 1행이 비어도 자리를 유지해 항상 2번째 행에 둔다.
                      const combEntries = Object.entries(catPts.combined).filter(([, v]) => v > 0);
                      const row1Has = catPts.nonComb.f + catPts.nonComb.l + catPts.nonComb.s + catPts.nonComb.p > 0;
                      const ptsChips = hasPts ? (
                        <div className={`flex flex-col items-end gap-0.5 ${isOther ? 'opacity-50' : ''}`}>
                          {(row1Has || combEntries.length > 0) && (
                            <div className="flex flex-wrap justify-end gap-0.5 min-h-[13px]">
                              {catPts.nonComb.f > 0 && <span className="cal-pt-chip text-[9px] leading-none bg-blue-50 text-blue-700 px-0.5 py-0.5 rounded">부{catPts.nonComb.f}</span>}
                              {catPts.nonComb.l > 0 && <span className="cal-pt-chip text-[9px] leading-none bg-orange-50 text-orange-700 px-0.5 py-0.5 rounded">낙{catPts.nonComb.l}</span>}
                              {catPts.nonComb.s > 0 && <span className="cal-pt-chip text-[9px] leading-none bg-green-50 text-green-700 px-0.5 py-0.5 rounded">표{catPts.nonComb.s}</span>}
                              {catPts.nonComb.p > 0 && <span className="cal-pt-chip text-[9px] leading-none bg-pink-50 text-pink-700 px-0.5 py-0.5 rounded">입자{catPts.nonComb.p}</span>}
                            </div>
                          )}
                          {combEntries.length > 0 && (
                            <div className="flex flex-wrap justify-end gap-0.5">
                              {combEntries.map(([major, v]) => (
                                <span key={major} className={`cal-pt-chip text-[9px] leading-none px-0.5 py-0.5 rounded ${majorChipCls[major] || 'bg-purple-100 text-purple-700'}`}>{majorAbbr[major] || major.slice(0, 1)}{v}</span>
                              ))}
                            </div>
                          )}
                        </div>
                      ) : null;
                      // 날짜를 하나 골라 둔 상태면 다른 날짜 옆에 ⇄(교체) 버튼 — 누르면 두 날의 일정을 서로 바꾼다
                      const swapBtn = adminUnlocked && selectedDay && selectedDay !== dateStr && !isOther ? (
                        <button type="button" onClick={(e) => { e.stopPropagation(); swapDays(selectedDay, dateStr); }}
                          title={`${selectedDay.slice(5).replace('-', '/')} 일정과 이 날 일정을 서로 교체`}
                          className="cal-swap-btn print:hidden shrink-0 w-5 h-5 flex items-center justify-center rounded-full text-[11px] leading-none text-indigo-500 bg-indigo-50 border border-indigo-200 opacity-60 hover:opacity-100 hover:bg-indigo-600 hover:text-white">⇄</button>
                      ) : null;
                      const blockedBadge = isBlocked
                        ? <span className="text-[9px] leading-none text-purple-600 bg-purple-100 px-1 py-0.5 rounded shrink-0">비움</span>
                        : null;
                      const ot = !isOther ? overtime[dateStr] : null;
                      // 같은 팀 팀원이 공유한 기록 — 일정 칸이 아니라 내 연차·연장 배지와 같은 자리에 합쳐 보여주고,
                      // 이름은 마우스를 올렸을 때 툴팁에만 나온다.
                      const tm = isOther ? [] : (teamByDate[dateStr] || []);
                      const hasAny = !!ot || tm.length > 0;
                      const leaveCnt = { annual: 0, am: 0, pm: 0 };
                      if (ot?.leave) leaveCnt[ot.leave] = (leaveCnt[ot.leave] || 0) + 1;
                      tm.forEach(r => { if (r.leave) leaveCnt[r.leave] = (leaveCnt[r.leave] || 0) + 1; });
                      const tmSpecial = tm.some(r => r.workStart || r.workEnd);
                      const tmWorkCnt = tm.filter(r => r.early > 0 || r.hours > 0).length;
                      const overtimeBtn = isOther ? null : (
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); setOvertimeTip(null); loadAdminTargets(); setOvertimeEdit({ date: dateStr, target: '', tLeave: '', hours: ot?.hours ? String(ot.hours) : '', early: ot?.early ? String(ot.early) : '', memo: ot?.memo || '', earlyMemo: ot?.earlyMemo || '', workStart: ot?.workStart || '', workEnd: ot?.workEnd || '', special: dow === 0 || dow === 6 || isHol, leave: ot?.leave || '' }); }}
                          onMouseEnter={(e) => {
                            const r = e.currentTarget.getBoundingClientRect();
                            setOvertimeTip({ x: Math.max(8, Math.min(r.left, window.innerWidth - 270)), y: r.bottom + 6, top: r.top - 6, flip: r.bottom + 160 > window.innerHeight, date: dateStr, ot, team: tm });
                          }}
                          onMouseLeave={() => setOvertimeTip(null)}
                          className={`cal-ot-btn print:hidden shrink-0 flex ${hasAny ? 'flex-col items-start gap-px leading-none hover:brightness-95' : 'items-center gap-0.5 leading-none rounded px-1 py-0.5'} text-[9px] transition-opacity ${
                            hasAny ? '' : 'text-gray-400 hover:text-amber-600 hover:bg-amber-50 opacity-0 group-hover:opacity-100'
                          }`}
                        >
                          {!hasAny && <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>}
                          {/* 가로로 늘리지 않고 세로로 쌓고, 종류는 글자 대신 배지 색으로 구분한다:
                              휴가(빨강) → 조출(하늘) → 연장(노랑). 시간은 "1h"처럼 숫자만 쓴다. */}
                          {['annual', 'am', 'pm'].filter(k => leaveCnt[k] > 0).map(k => (
                            <span key={k} className="rounded px-1 py-0.5 font-semibold bg-red-100 text-red-600">{LEAVE_LABEL[k]}{leaveCnt[k] > 1 ? leaveCnt[k] : ''}</span>
                          ))}
                          {/* 주말·공휴일 특근: 빨간 배지 + 시작~종료 시각 */}
                          {ot && (ot.workStart || ot.workEnd) && (
                            <>
                              <span className="rounded px-1 py-0.5 font-bold bg-red-500 text-white">특근</span>
                              <span className="rounded px-1 py-0.5 font-semibold bg-red-100 text-red-700">{ot.workStart || '?'}~{ot.workEnd || '?'}</span>
                            </>
                          )}
                          {!(ot && (ot.workStart || ot.workEnd)) && tmSpecial && <span className="rounded px-1 py-0.5 font-bold bg-red-500 text-white">특근</span>}
                          {ot && ot.early > 0 && <span className="rounded px-1 py-0.5 font-semibold bg-sky-100 text-sky-700">{ot.early}h</span>}
                          {ot && ot.hours > 0 && <span className="rounded px-1 py-0.5 font-semibold bg-amber-100 text-amber-700">{ot.hours}h</span>}
                          {tmWorkCnt > 0 && <span className="rounded px-1 py-0.5 font-semibold bg-slate-100 text-slate-600" title="">👥{tmWorkCnt}</span>}
                        </button>
                      );
                      return isHol ? (
                        <div className="mb-0.5">
                          <div className="flex items-center gap-0.5">
                            <div className={dateNumClass}>{day}</div>
                            {swapBtn}
                            {overtimeBtn}
                            <span className="text-[9px] leading-none text-red-500 truncate">{holidays[dateStr]}</span>
                            {blockedBadge}
                          </div>
                          {ptsChips && <div className="mt-0.5">{ptsChips}</div>}
                        </div>
                      ) : (
                        <div className="flex items-start justify-between gap-0.5 mb-0.5">
                          {/* 날짜·연장/휴가 배지는 자기 폭만큼 확보(shrink-0), 포인트 칩은 남은 폭을 쓰며 오른쪽 끝에 붙는다 */}
                          <div className="flex items-center gap-0.5 shrink-0 min-h-6">
                            <div className={dateNumClass}>{day}</div>
                            {swapBtn}
                            {overtimeBtn}
                            {blockedBadge}
                          </div>
                          {ptsChips && <div className="flex-1 min-w-0">{ptsChips}</div>}
                        </div>
                      );
                    })()}

                    <div className={`cal-events flex flex-col gap-0.5 ${isOther ? 'opacity-50' : ''}`}>
                      {calibEvts.length > 0 && (
                        <div
                          className="text-xs px-1 py-0.5 rounded truncate"
                          style={getCalibChipStyle()}
                          title={calibEvts.map(c => `${c.name} (${dDayText(c.next_calib_date)})`).join('\n')}
                        >교정일정 {calibEvts.length}건</div>
                      )}
                      {(() => {
                        const bt = isOther ? [] : boardTasksFor(dateStr);
                        if (bt.length === 0) return null;
                        return (
                          <div className="cal-board print:hidden text-xs px-1 py-0.5 rounded truncate bg-teal-50 border border-teal-200 text-teal-700"
                            title={bt.map(b => `${b.name} — ${b.workers.join(', ')}${b.due ? ' (마감)' : ''}`).join('\n')}>
                            🧪 업무 {bt.length}건
                          </div>
                        );
                      })()}
                      {/* 임시일정은 항상 정규 일정보다 위에 표시 */}
                      {tempEvts.map((t, i) => (
                        <div
                          key={`t${i}`}
                          onClick={(e) => e.stopPropagation()}
                          {...tempDragProps(t, dateStr)}
                          className={`text-xs px-1 py-0.5 rounded truncate bg-orange-50 border border-orange-200 text-orange-600 ${t.done ? 'cal-done line-through opacity-60' : adminUnlocked ? 'cursor-grab active:cursor-grabbing' : ''}`}
                          title={`${t.name}[임시]${t.done ? ' [완료]' : adminUnlocked ? ' · 끌어서 다른 날짜로 옮길 수 있습니다' : ''}`}
                        >{t.name}[임시]</div>
                      ))}
                      {schedEvts.map(({ zone, measurement }, i) => {
                        const bounds = getDragBounds(measurement, scheduleAvoid);
                        const noPts = !(zone.points_surface || zone.points_float || zone.points_fall || zone.points_particle);
                        const isDone = completions.has(`${zone.id}_${measurement.num}`);
                        const mine = isMine(zone.id, measurement.num); // 본인 담당이면 눈에 띄게
                        return (
                          <div
                            key={`s${i}`}
                            data-focus={focusOn
                              ? (() => {
                                const ms = !isOther && focus.start && measurement.isFirst, me = !isOther && focus.end && measurement.isLast;
                                return ms && me ? 'match-both' : ms ? 'match-start' : me ? 'match-end' : 'dim';
                              })()
                              : flashTarget ? (flashTarget.zoneId === zone.id && flashTarget.num === measurement.num ? 'match' : 'dim') : undefined}
                            draggable={!isDone && adminUnlocked}
                            onDragStart={(!isDone && adminUnlocked) ? (e) => {
                              e.stopPropagation(); setHoverTip(null); chipDraggingRef.current = true; setChipDragging(true);
                              e.dataTransfer.effectAllowed = 'move';
                              e.dataTransfer.setData('text/plain', JSON.stringify({
                                zoneId: zone.id,
                                num: measurement.num,
                                type: measurement.type,
                                minDateStr: format(bounds.min, 'yyyy-MM-dd'),
                                maxDateStr: format(bounds.max, 'yyyy-MM-dd'),
                                fromDateStr: format(measurement.date, 'yyyy-MM-dd'),
                                spanMonths: measurement.spanMonths || 1,
                                isFirst: !!measurement.isFirst,
                              }));
                            } : undefined}
                            onDragEnd={(!isDone && adminUnlocked) ? () => setDragOverDay(null) : undefined}
                            onClick={(e) => e.stopPropagation()}
                            className={`text-xs rounded overflow-hidden flex items-stretch min-w-0 ${isDone ? 'cal-done opacity-60 cursor-default' : 'cursor-grab active:cursor-grabbing'} ${mine ? 'ring-2 ring-indigo-500' : ''} ${flashTarget?.zoneId === zone.id && flashTarget?.num === measurement.num ? 'flash-highlight' : ''}`}
                            style={getChipStyle(zone.category, zone.grade)}
                            onMouseEnter={(e) => {
                              // 툴팁이 같은 날(요일 칸)의 다른 일정을 가리지 않도록 위·아래가 아니라 날짜 칸의 옆에
                              // 띄운다 — 오른쪽 공간이 모자라면 왼쪽에. 세로는 칩 높이에 맞추되 화면 안으로 보정한다.
                              const cellR = (e.currentTarget.closest('.cal-day') || e.currentTarget).getBoundingClientRect();
                              const r = e.currentTarget.getBoundingClientRect();
                              const TIP_W = 288, TIP_H = 200, GAP = 6;
                              const x = cellR.right + GAP + TIP_W <= window.innerWidth - 8 ? cellR.right + GAP : Math.max(8, cellR.left - GAP - TIP_W);
                              const y = Math.max(8, Math.min(r.top, window.innerHeight - TIP_H - 8));
                              setHoverTip({ x, y, flip: false, zone, measurement, isDone, mine, noPts });
                            }}
                            onMouseLeave={() => setHoverTip(null)}
                            onContextMenu={(e) => openZoneMenu(e, zone, measurement)}
                          >
                            {measurement.isFirst && <span className="w-1 shrink-0" style={{ backgroundColor: '#22c55e' }} />}
                            {/* 이름이 길면 이름만 …로 줄이고, 앞의 단계 버튼과 뒤의 -회차는 항상 보이게 한다 */}
                            <span className={`cal-chip-pad flex items-center min-w-0 flex-1 px-1 py-0.5 ${isDone ? 'cal-done line-through' : ''} ${(measurement.isFirst || measurement.isLast) ? 'font-semibold' : ''}`}>
                              {mine && <span className="font-bold shrink-0">👤 </span>}
                              <span className="shrink-0 flex items-center"><GradeBadge color={gradeBtnColor(zone.grade)} grade={zone.grade} /></span>
                              <span className="truncate min-w-0">{zone.name}</span>
                              <span className="cal-round shrink-0 ml-0.5">[{measurement.num}/{totalCount(zone) || measurement.num}]</span>
                              {/* 포인트 미입력 표시(***)는 이름 뒤 오른쪽 끝에 둔다 */}
                              {noPts && <span className="text-red-600 font-bold shrink-0 ml-0.5">***</span>}
                            </span>
                            {measurement.isLast && <span className="w-1 shrink-0" style={{ backgroundColor: '#ef4444' }} />}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          </>
          )}

          {/* Legend */}
          <div className="cal-legend flex flex-wrap gap-x-4 gap-y-1.5 px-4 py-2.5 border-t border-gray-100 bg-gray-50">
            <button
              onClick={e => {
                const x = Math.max(10, Math.min(e.clientX - 104, window.innerWidth - 224));
                const y = Math.max(10, e.clientY - 280);
                setColorPicker({ key: 'calib', label: '교정', type: 'calib', x, y });
              }}
              className="flex items-center gap-1.5 text-xs text-gray-500 hover:text-gray-800 transition-colors group"
              title="클릭하여 색상 변경"
            >
              <span className="w-3 h-3 rounded inline-block border transition-transform group-hover:scale-125"
                style={{ backgroundColor: (chipColors.calib ?? DEFAULT_CHIP_COLORS.calib).bg, borderColor: (chipColors.calib ?? DEFAULT_CHIP_COLORS.calib).border }} />
              교정
              <span className="text-[9px] text-gray-300 group-hover:text-blue-400 leading-none">✎</span>
            </button>
            {/* 범례는 대분류만 — 소분류는 대분류 색상을 따름 */}
            {MAJOR_CATS.map(cat => {
              const c = chipColors[`cat_${cat}`] ?? DEFAULT_CHIP_COLORS[`cat_${cat}`] ?? { bg: '#f3f4f6', border: '#e5e7eb' };
              return (
                <button
                  key={cat}
                  onClick={e => {
                    const x = Math.max(10, Math.min(e.clientX - 104, window.innerWidth - 224));
                    const y = Math.max(10, e.clientY - 280);
                    setColorPicker({ key: `cat_${cat}`, label: cat, type: 'cat', x, y });
                  }}
                  className="flex items-center gap-1.5 text-xs text-gray-500 hover:text-gray-800 transition-colors group"
                  title="클릭하여 색상 변경"
                >
                  <span className="w-3 h-3 rounded inline-block border transition-transform group-hover:scale-125"
                    style={{ backgroundColor: c?.bg, borderColor: c?.border }} />
                  {cat}
                  <span className="text-[9px] text-gray-300 group-hover:text-blue-400 leading-none">✎</span>
                </button>
              );
            })}
            {/* Grade text — click to edit text color */}
            <div className="flex items-center gap-2 text-xs">
              {['P1', 'P2', 'P3', '유지관리'].map(grade => {
                const c = chipColors[`grade_${grade}`] ?? DEFAULT_CHIP_COLORS[`grade_${grade}`];
                return (
                  <button
                    key={grade}
                    onClick={e => {
                      const x = Math.max(10, Math.min(e.clientX - 104, window.innerWidth - 224));
                      const y = Math.max(10, e.clientY - 220);
                      setColorPicker({ key: `grade_${grade}`, label: grade, type: 'grade', x, y });
                    }}
                    className="font-semibold hover:opacity-60 transition-opacity group flex items-center gap-0.5"
                    style={{ color: c?.text }}
                    title="클릭하여 색상 변경"
                  >
                    {grade}<span className="text-[9px] text-gray-300 group-hover:text-blue-400 leading-none font-normal">✎</span>
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-1.5 text-xs text-gray-500">
              <span className="inline-flex items-stretch w-5 h-3 rounded overflow-hidden border border-gray-200 bg-white">
                <span className="w-1 shrink-0" style={{ backgroundColor: '#22c55e' }} />
              </span>첫 측정
            </div>
            <div className="flex items-center gap-1.5 text-xs text-gray-500">
              <span className="inline-flex items-stretch w-5 h-3 rounded overflow-hidden border border-gray-200 bg-white">
                <span className="flex-1" />
                <span className="w-1 shrink-0" style={{ backgroundColor: '#ef4444' }} />
              </span>마지막 측정
            </div>
          </div>
        </div>

        {/* Sidebar — 팝업 모드(sidePopup)에서는 숨기고, 날짜를 고르면 같은 내용을 가운데 팝업으로 띄운다 */}
        {(!sidePopup || viewMode !== 'calendar' || (selectedDay && popupClosedFor !== selectedDay)) && (() => {
          const asPopup = sidePopup && viewMode === 'calendar' && !!selectedDay;
          return (
        <div className={asPopup ? 'fixed inset-0 z-[140] bg-black/30 flex items-center justify-center p-4' : 'w-64 shrink-0 flex flex-col gap-3 overflow-hidden'}
          style={asPopup ? undefined : { maxHeight: calHeight ? `${calHeight}px` : undefined }}
          onClick={asPopup ? () => setPopupClosedFor(selectedDay) : undefined}>
        <div className={asPopup ? 'relative w-[26rem] max-w-[95vw] max-h-[80vh] flex flex-col gap-3' : 'contents'} onClick={asPopup ? (e) => e.stopPropagation() : undefined}>
          {asPopup && (
            <button type="button" onClick={() => setPopupClosedFor(selectedDay)} title="닫기(날짜 선택은 유지 — 다른 날짜의 ⇄로 일정 교체 가능, Esc로 선택 해제)"
              className="absolute -top-3 -right-3 z-10 w-8 h-8 rounded-full bg-white text-gray-500 hover:text-gray-900 shadow-lg border border-gray-200 text-sm">✕</button>
          )}
          {/* Selected day events */}
          {selectedDay && (
            <div className="bg-white rounded-xl border border-gray-200 flex flex-col flex-1 min-h-0">
              <div className={`px-4 py-3 ${hdBg} text-white shrink-0`}>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className={`text-xs ${hdSub}`}>{selectedDay.slice(0,4)}년 {MONTH_KR[parseInt(selectedDay.slice(5,7)) - 1]} · {DOW_LABELS[selDow]}요일</p>
                  <p className="text-lg font-bold">{parseInt(selectedDay.slice(8,10))}일 일정</p>
                  {/* 이 날 누가 휴가인지 — 내 휴가 + 같은 팀(관리자는 전체)에 공유된 연차·반차 */}
                  {(() => {
                    const LB = { annual: '연차', am: '오전반차', pm: '오후반차' };
                    const rows = [];
                    const seen = new Set();
                    const add = (name, leave) => { const k = `${name}|${leave}`; if (!leave || seen.has(k)) return; seen.add(k); rows.push({ name, leave }); };
                    if (currentMember && overtime[selectedDay]?.leave) add(currentMember.username, overtime[selectedDay].leave);
                    (teamByDate[selectedDay] || []).forEach(r => add(r.username, r.leave));
                    if (rows.length === 0) return null;
                    return (
                      <div className="flex flex-wrap items-center gap-1 mt-1">
                        {['annual', 'am', 'pm'].map(k => {
                          const names = rows.filter(r => r.leave === k).map(r => r.name);
                          return names.length > 0 ? (
                            <span key={k} className="inline-flex items-center h-[18px] px-1.5 rounded bg-red-100 text-red-600 text-[10px] font-semibold whitespace-nowrap">
                              {LB[k]} {names.join(', ')}
                            </span>
                          ) : null;
                        })}
                      </div>
                    );
                  })()}
                  {isSelHol && (
                    <p className={`text-xs mt-0.5 ${hdSub}`}>🎌 {holidays[selectedDay]}</p>
                  )}
                </div>
                <div className="flex flex-col items-end gap-1.5 shrink-0">
                  <button
                    onClick={() => {
                      if (!requireAdmin()) return;
                      if (blockedDates.has(selectedDay)) { showError('일정비우기가 체크되어있습니다'); return; }
                      setAddSchedName('');
                      setAddSchedPts({ surface: '', float: '', fall: '', particle: '' });
                      setAddSchedPopup({ date: selectedDay });
                    }}
                    className="px-2.5 py-1 text-xs font-medium text-white bg-white/20 hover:bg-white/30 rounded-lg transition-colors whitespace-nowrap"
                  >+ 일정 추가</button>
                  {(selectedScheduleEvents.length > 0 || blockedDates.has(selectedDay)) && (
                    <label className="flex items-center gap-1 text-xs text-white/90 cursor-pointer select-none whitespace-nowrap"
                      title="체크 시 이 날의 모든 일정을 다른 날로 옮기고, 이 날에는 어떤 일정도 배치되지 않습니다">
                      <input type="checkbox" checked={blockedDates.has(selectedDay)}
                        onChange={e => handleToggleBlockDay(selectedDay, e.target.checked)} className="rounded" />
                      일정비우기
                    </label>
                  )}
                </div>
              </div>
              {/* 이 날 측정 포인트 합계 — 달력 칸의 포인트 칩과 같은 기준(부유균·낙하균·표면균·부유입자, 질소·압축은 대분류별) */}
              {(() => {
                const sum = { f: 0, l: 0, s: 0, p: 0 }, comb = {};
                selectedScheduleEvents.forEach(({ zone }) => {
                  if (isCombinedCat(zone.category, scheduleConfig)) {
                    const major = getMajorCat(zone.category, scheduleConfig);
                    comb[major] = (comb[major] || 0) + (zone.points_float || 0);
                  } else {
                    sum.f += zone.points_float || 0; sum.l += zone.points_fall || 0; sum.s += zone.points_surface || 0; sum.p += zone.points_particle || 0;
                  }
                });
                // 임시일정 포인트도 유형별 합계에 합친다(별도 "임시" 칩 없음)
                (tempByDate[selectedDay] || []).forEach(e => {
                  sum.f += e.points_float || 0; sum.l += e.points_fall || 0; sum.s += e.points_surface || 0; sum.p += e.points_particle || 0;
                });
                const total = sum.f + sum.l + sum.s + sum.p + Object.values(comb).reduce((a, b) => a + b, 0);
                if (total <= 0) return null;
                // 달력 칸과 같은 모양: 1행 부·낙·표·입자(한 줄, 줄바꿈 없음), 2행 질소·압축 — 모두 왼쪽 정렬
                const chip = 'inline-flex items-center h-[18px] text-[10px] font-semibold leading-none px-1.5 rounded whitespace-nowrap';
                const majorName = { '질소가스': '질소', '압축공기': '압축' };
                const majorCls = { '질소가스': 'bg-purple-100 text-purple-700', '압축공기': 'bg-yellow-100 text-yellow-700', '용수': 'bg-teal-100 text-teal-700' };
                const combList = Object.entries(comb).filter(([, v]) => v > 0);
                return (
                  <div className="mt-2 pt-2 border-t border-white/15 flex items-start gap-1.5">
                    {/* "합계" 라벨을 왼쪽에 두고, 칩들(부·낙·표·입자 / 질소·압축)은 같은 왼쪽선에서 시작하게 한다 */}
                    <span className={`text-[10px] shrink-0 h-[18px] inline-flex items-center ${hdSub}`}>합계</span>
                    <div className="space-y-1 min-w-0">
                      {(sum.f + sum.l + sum.s + sum.p) > 0 && (
                        <div className="flex flex-nowrap items-center justify-start gap-1">
                          {sum.f > 0 && <span className={`${chip} bg-blue-50 text-blue-700`}>부{sum.f}</span>}
                          {sum.l > 0 && <span className={`${chip} bg-orange-50 text-orange-700`}>낙{sum.l}</span>}
                          {sum.s > 0 && <span className={`${chip} bg-green-50 text-green-700`}>표{sum.s}</span>}
                          {sum.p > 0 && <span className={`${chip} bg-pink-50 text-pink-700`}>입자{sum.p}</span>}
                        </div>
                      )}
                      {combList.length > 0 && (
                        <div className="flex flex-wrap items-center justify-start gap-1">
                          {combList.map(([m, v]) => (
                            <span key={m} className={`${chip} ${majorCls[m] || 'bg-purple-100 text-purple-700'}`}>{majorName[m] || m} {v}</span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}
              </div>
              <div className="flex-1 overflow-y-auto min-h-0">

              {selectedCalibEvents.length > 0 && (
                <>
                  <div className="px-4 py-1.5 bg-orange-50 border-b border-orange-100">
                    <span className="text-xs font-semibold text-orange-600">교정 일정</span>
                  </div>
                  <div className="divide-y divide-gray-50">
                    {selectedCalibEvents.map(c => (
                      <div key={c.id} className="px-4 py-3">
                        <p className="text-sm font-semibold text-gray-800">{c.name}</p>
                        <p className="text-xs text-gray-400 mt-0.5">S/N: {c.sn || '-'}</p>
                        <p className={`text-xs font-bold mt-1 ${
                          differenceInDays(parseISO(c.next_calib_date), today) < 0 ? 'text-red-600' : 'text-orange-500'
                        }`}>{dDayText(c.next_calib_date)}</p>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {/* 임시일정은 항상 정규 측정 일정보다 위에 표시 */}
              {selectedTempEvents.length > 0 && (
                <>
                  <div className="px-4 py-1.5 bg-orange-50 border-b border-orange-100">
                    <span className="text-xs font-semibold text-orange-600">임시 일정 ({selectedTempEvents.length}건)</span>
                  </div>
                  <div className="divide-y divide-gray-50">
                    {selectedTempEvents.map(t => (
                      <div key={t.id} className={`px-4 py-2.5 ${adminUnlocked && !t.done ? 'cursor-grab active:cursor-grabbing' : ''}`} {...tempDragProps(t, selectedDay)}
                        title={adminUnlocked && !t.done ? '끌어서 달력의 다른 날짜로 옮길 수 있습니다' : undefined}>
                        <div className="flex items-center justify-between gap-1 mb-1">
                          <div className="flex items-center gap-1">
                            <span className="text-xs font-medium px-1.5 py-0.5 rounded bg-orange-50 border border-orange-200 text-orange-600">임시</span>
                            {t.done && <span className="text-xs bg-green-500 text-white px-1 py-0.5 rounded font-bold">✓완료</span>}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              onClick={() => { if (requireAdmin()) { setEditingTempId(t.id); setEditingTempName(t.name); } }}
                              className="text-xs text-gray-400 hover:text-blue-500 leading-none"
                              title="이름 수정"
                            >✎</button>
                            <button
                              onClick={() => { if (!requireAdmin()) return; setDeleteTempPrompt(t); }}
                              className="text-xs text-gray-400 hover:text-red-500 leading-none"
                              title="삭제"
                            >✕</button>
                          </div>
                        </div>
                        {editingTempId === t.id ? (
                          <input
                            autoFocus
                            className="text-sm font-medium text-gray-800 border border-blue-400 rounded px-1.5 py-0.5 w-full focus:outline-none"
                            value={editingTempName}
                            onChange={e => setEditingTempName(e.target.value)}
                            onClick={e => e.stopPropagation()}
                            onKeyDown={e => { if (e.key === 'Enter') renameTempSchedule(t, editingTempName); if (e.key === 'Escape') setEditingTempId(null); }}
                            onBlur={() => renameTempSchedule(t, editingTempName)}
                          />
                        ) : (
                          <p
                            className={`text-sm font-medium cursor-pointer ${t.done ? 'text-gray-400 line-through' : 'text-gray-800'}`}
                            title="더블클릭하여 완료 처리"
                            onDoubleClick={() => toggleTempDone(t)}
                          >{t.name}</p>
                        )}
                        {(t.points_surface || t.points_float || t.points_fall || t.points_particle) ? (
                          <div className="flex gap-1 mt-1 flex-nowrap justify-start">
                            {t.points_float > 0 && <span className="text-[10px] bg-blue-50 text-blue-600 px-1 py-0.5 rounded whitespace-nowrap">부{t.points_float}</span>}
                            {t.points_fall > 0 && <span className="text-[10px] bg-orange-50 text-orange-600 px-1 py-0.5 rounded whitespace-nowrap">낙{t.points_fall}</span>}
                            {t.points_surface > 0 && <span className="text-[10px] bg-green-50 text-green-600 px-1 py-0.5 rounded whitespace-nowrap">표{t.points_surface}</span>}
                            {t.points_particle > 0 && <span className="text-[10px] bg-pink-50 text-pink-600 px-1 py-0.5 rounded whitespace-nowrap">입자{t.points_particle}</span>}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </>
              )}

              {selectedDay && (() => {
                const bt = boardTasksFor(selectedDay);
                if (bt.length === 0) return null;
                const KL = { daily: '매일', weekly: '주간', monthly: '월간', '': '' };
                const ST = { todo: '대기', doing: '진행중', done: '완료' };
                return (
                  <>
                    <div className="px-4 py-1.5 bg-teal-50 border-b border-teal-100">
                      <span className="text-xs font-semibold text-teal-700">🧪 업무({bt.length}건)</span>
                    </div>
                    <div className="px-3 py-2 border-b border-gray-100 space-y-1">
                      {bt.map(b => (
                        <div key={b.id} className={`flex items-center gap-1.5 text-xs ${b.status === 'done' ? 'text-gray-400' : 'text-gray-700'}`}>
                          <span className="inline-flex items-center gap-0.5 shrink-0">{b.workers.map(w => <span key={w} className={`w-2 h-2 rounded-full ${workerDot(boardInfo.staff, w)}`} />)}</span>
                          <span className={`truncate ${b.status === 'done' ? 'line-through' : ''}`} title={b.name}>{b.time && <span className="text-gray-400 mr-1">{b.time}</span>}{b.name}</span>
                          <span className="ml-auto shrink-0 text-[10px] text-gray-400 whitespace-nowrap">{b.workers.join(', ')}{KL[b.kind] ? ` · ${KL[b.kind]}` : ''}{b.due ? ` · 마감${b.status ? ' ' + ST[b.status] : ''}` : ''}</span>
                        </div>
                      ))}
                    </div>
                  </>
                );
              })()}

              {selectedDay && (selectedScheduleEvents.length > 0 || blockedDates.has(selectedDay)) && (
                <div className="px-4 py-1.5 bg-blue-50 border-b border-blue-100 flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-blue-600 whitespace-nowrap">측정일정({selectedScheduleEvents.length}건)</span>
                  {selectedScheduleEvents.length > 0 && (
                    <button onClick={() => addAllMeasTodos(selectedDay)}
                      className="flex items-center gap-1 text-xs text-orange-600 hover:text-orange-700 shrink-0"
                      title="이 날의 모든 측정을 할일 알람으로 한 번에 추가">
                      🔔 전체알람 추가
                    </button>
                  )}
                </div>
              )}

              {blockedDates.has(selectedDay) && selectedScheduleEvents.length === 0 && (
                <p className="px-4 py-3 text-sm text-gray-400">이 날은 일정비우기로 설정되어 있습니다.</p>
              )}

              {selectedScheduleEvents.length > 0 && (
                <>
                  <div className="divide-y divide-gray-50">
                    {selectedScheduleEvents.map(({ zone, measurement }) => {
                      const bounds = getDragBounds(measurement, scheduleAvoid);
                      const compKey = `${zone.id}_${measurement.num}`;
                      const isDone = completions.has(compKey);
                      return (
                        <div
                          key={`${zone.id}-${measurement.num}`}
                          className={`px-4 py-2.5 cursor-pointer select-none ${isDone ? 'bg-green-50/60' : 'hover:bg-gray-50/50'} ${flashTarget?.zoneId === zone.id && flashTarget?.num === measurement.num ? 'flash-highlight' : ''}`}
                          style={{
                            borderLeft: measurement.isFirst ? '3px solid #22c55e' : measurement.isLast ? '3px solid #ef4444' : undefined,
                          }}
                          onContextMenu={(e) => openZoneMenu(e, zone, measurement)}
                          onDoubleClick={() => { if (requireAdmin()) openCompletion({ zoneId: zone.id, zoneName: zone.name, grade: zone.grade, num: measurement.num, dateStr: selectedDay, isCompleted: isDone }); }}
                        >
                          <div className="flex items-center justify-between gap-1 mb-1">
                            <div className="flex items-center gap-1">
                              <GradeBadge color={gradeBtnColor(zone.grade)} grade={zone.grade} size="md" />
                              {measurement.isFirst && <span className="text-xs text-green-600 font-bold">첫측정</span>}
                              {measurement.isLast && <span className="text-xs text-red-600 font-bold">마지막</span>}
                              {isDone && <span className="text-xs bg-green-500 text-white px-1 py-0.5 rounded font-bold">✓완료</span>}
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                onClick={e => { e.stopPropagation(); toggleMeasTodo(zone, measurement, selectedDay); }}
                                className={`text-sm leading-none ${hasMeasTodo(zone, measurement, selectedDay) ? 'text-orange-500' : 'text-gray-300 hover:text-orange-400'}`}
                                title={hasMeasTodo(zone, measurement, selectedDay) ? '할일 알람 추가됨 (클릭 해제)' : '이 측정을 할일 알람으로 추가'}
                              >{hasMeasTodo(zone, measurement, selectedDay) ? '🔔' : '🔕'}</button>
                              <span className="text-xs text-gray-400">#{measurement.num} / {totalCount(zone)}</span>
                            </div>
                          </div>
                          <p className={`text-sm font-medium break-words ${isDone ? 'text-gray-400 line-through' : 'text-gray-800'}`}>
                            {zone.name}
                          </p>
                          {assigneeLabel(zone.id, measurement.num) && (
                            <p className={`text-xs mt-0.5 ${isMine(zone.id, measurement.num)
                              ? 'text-white bg-indigo-600 inline-block px-1.5 py-0.5 rounded font-bold'
                              : 'text-indigo-600 font-medium'}`}>
                              👤 {assigneeLabel(zone.id, measurement.num)}{isMine(zone.id, measurement.num) ? ' (나)' : ''}
                            </p>
                          )}
                          <p className="text-xs text-gray-400 mt-0.5">
                            측정주기: {format(bounds.min, 'MM/dd')}~{format(bounds.max, 'MM/dd')}
                          </p>
                          {!(zone.points_surface || zone.points_float || zone.points_fall || zone.points_particle) && (
                            <p className="text-xs font-bold text-red-600 mt-0.5">포인트 입력 필요</p>
                          )}
                          {(zone.points_surface || zone.points_float || zone.points_fall || zone.points_particle) ? (
                            <div className="flex gap-1 mt-1 flex-nowrap justify-start">
                              {isCombinedCat(zone.category, scheduleConfig) ? (
                                <span className={`text-[10px] px-1 py-0.5 rounded font-medium ${({ '질소가스': 'bg-purple-100 text-purple-700', '압축공기': 'bg-yellow-100 text-yellow-700', '용수': 'bg-teal-100 text-teal-700' })[getMajorCat(zone.category, scheduleConfig)] || 'bg-gray-100 text-gray-700'}`}>
                                  {({ '질소가스': '질소', '압축공기': '압축' }[getMajorCat(zone.category, scheduleConfig)]) || getMajorCat(zone.category, scheduleConfig)} {zone.points_float || 0}
                                </span>
                              ) : (
                                <>
                                  {zone.points_float > 0 && <span className="text-[10px] bg-blue-50 text-blue-600 px-1 py-0.5 rounded whitespace-nowrap">부{zone.points_float}</span>}
                                  {zone.points_fall > 0 && <span className="text-[10px] bg-orange-50 text-orange-600 px-1 py-0.5 rounded whitespace-nowrap">낙{zone.points_fall}</span>}
                                  {zone.points_surface > 0 && <span className="text-[10px] bg-green-50 text-green-600 px-1 py-0.5 rounded whitespace-nowrap">표{zone.points_surface}</span>}
                                  {zone.points_particle > 0 && <span className="text-[10px] bg-pink-50 text-pink-600 px-1 py-0.5 rounded whitespace-nowrap">입자{zone.points_particle}</span>}
                                </>
                              )}
                            </div>
                          ) : null}
                          {!isDone && <p className="text-[10px] text-gray-300 mt-1">더블클릭으로 완료 처리</p>}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              {selectedCalibEvents.length === 0 && selectedScheduleEvents.length === 0 && selectedTempEvents.length === 0 && !blockedDates.has(selectedDay) && boardTasksFor(selectedDay).length === 0 && (
                <p className="px-4 py-3 text-sm text-gray-400">일정 없음</p>
              )}
              </div>
            </div>
          )}

          {/* 이번 달 측정 포인트 — 날짜를 고르지 않았을 때 보인다. 종류별 월 합계와 일 평균(측정이 있는 날 기준).
              달력 칸의 포인트 칩과 같은 기준: 부유균·낙하균·표면균·부유입자, 질소·압축은 대분류별 통합 값, 임시일정 포함 */}
          {!selectedDay && (() => {
            const ms = pointStats(`${year}-${String(month).padStart(2, '0')}-`);
            const avg = (v, d) => (d ? (Math.round((v / d) * 10) / 10).toLocaleString() : '0');
            return (
              <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
                <button type="button" onClick={() => setYearPts(year)} title="눌러서 연간 측정 포인트 보기"
                  className="w-full px-4 py-2.5 border-b border-gray-100 bg-gray-50 hover:bg-blue-50 flex items-baseline gap-2 text-left">
                  <p className="text-xs font-semibold text-gray-600 whitespace-nowrap">📊 {month}월 측정 포인트</p>
                  <span className="ml-auto text-[11px] text-gray-400 whitespace-nowrap" title="측정이 하나라도 있는 날 수">측정일 {ms.totalDays}일 · <span className="text-blue-500 font-semibold">연간 ›</span></span>
                </button>
                <div className="px-4 pt-2 pb-1 grid grid-cols-[1fr_auto_auto] gap-x-3 text-[11px] text-gray-400">
                  <span>종류</span><span className="text-right">월 합계</span><span className="text-right w-16" title="그 종류를 측정한 날 기준 하루 평균">일 평균</span>
                </div>
                <div className="divide-y divide-gray-50">
                  {ms.rows.map(r => (
                    <div key={r.k} className={`px-4 py-1.5 grid grid-cols-[1fr_auto_auto] gap-x-3 items-center text-sm ${r.v ? '' : 'opacity-40'}`}>
                      <span className="flex items-center gap-2 text-gray-700"><span className={`w-2 h-2 rounded-full ${r.dot}`} />{r.name}</span>
                      <span className="text-right font-semibold text-gray-800 tabular-nums">{r.v.toLocaleString()}<span className="text-[11px] font-normal text-gray-400 ml-0.5">포인트</span></span>
                      <span className="text-right w-16 tabular-nums text-gray-600" title={`${r.name} 측정일 ${r.days}일 기준`}>{avg(r.v, r.days)}<span className="text-[10px] text-gray-400 ml-0.5">/{r.days}일</span></span>
                    </div>
                  ))}
                  <div className="px-4 py-2 grid grid-cols-[1fr_auto_auto] gap-x-3 items-center text-sm bg-gray-50/70">
                    <span className="font-semibold text-gray-700">합계</span>
                    <span className="text-right font-bold text-gray-900 tabular-nums">{ms.total.toLocaleString()}<span className="text-[11px] font-normal text-gray-400 ml-0.5">포인트</span></span>
                    <span className="text-right w-16 tabular-nums font-semibold text-gray-700" title={`측정일 ${ms.totalDays}일 기준`}>{avg(ms.total, ms.totalDays)}<span className="text-[10px] font-normal text-gray-400 ml-0.5">/{ms.totalDays}일</span></span>
                  </div>
                  {/* 예상 소요시간 — 일정 사이 이동 + 포인트 측정 + 같은 일정 안 포인트 사이 이동 */}
                  <div className="px-4 py-2 bg-amber-50/60">
                    <div className="flex items-center gap-2 text-sm">
                      <span className="font-semibold text-amber-800">⏱ 예상 소요</span>
                      <button type="button" onClick={() => setPtTimeEdit(v => !v)} title="계산 기준 바꾸기" className="text-[11px] text-gray-400 hover:text-blue-600">⚙</button>
                      <span className="ml-auto font-bold text-gray-900 tabular-nums">{fmtMin(ms.minutes)}</span>
                    </div>
                    <div className="text-[11px] text-gray-500 text-right tabular-nums">일 평균 {ms.totalDays ? fmtMin(ms.minutes / ms.totalDays) : '0분'} <span className="text-gray-400">/{ms.totalDays}일</span></div>
                    {ptTimeEdit && (
                      <div className="mt-2 p-2 rounded-lg border border-amber-200 bg-white text-[11px] text-gray-600 space-y-1">
                        {[['move', '일정 사이 이동'], ['inner', '같은 일정 안 포인트 사이 이동'], ['p', '부유입자 1포인트 측정'], ['f', '부유균 1포인트 측정'], ['l', '낙하균 1포인트 측정'], ['s', '표면균 1포인트 측정'], ['질소가스', '질소 1포인트 측정'], ['압축공기', '압축공기 1포인트 측정']].map(([k, l]) => (
                          <label key={k} className="flex items-center gap-1.5">
                            <span className="flex-1">{l}</span>
                            <input type="number" min="0" value={ptTime[k]} onChange={e => savePtTime({ ...ptTime, [k]: Math.max(0, Number(e.target.value) || 0) })} className="w-14 border border-gray-300 rounded px-1 py-0.5 text-right" />분
                          </label>
                        ))}
                        <p className="text-[10px] text-gray-400 leading-snug">일정 하나 = 이동 + 포인트별 측정시간 + (포인트 수−1)×포인트 사이 이동. 측정시간이 0분인 종류는 포인트 수에서도 빠집니다. 이 PC에만 저장됩니다.</p>
                        <button type="button" onClick={() => savePtTime({ ...PT_TIME_DEFAULT })} className="text-[10px] text-blue-600 hover:underline">기본값으로</button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })()}

          {/* 연간 측정 포인트 — 월별 합계 표 + 종류별 연 합계·월 평균·일 평균(그 종류를 측정한 날 기준) */}
          {yearPts && (() => {
            const months = Array.from({ length: 12 }, (_, i) => ({ m: i + 1, st: pointStats(`${yearPts}-${String(i + 1).padStart(2, '0')}-`) }));
            const ys = pointStats(`${yearPts}-`);
            const cols = ys.rows;
            const activeMonths = months.filter(x => x.st.total > 0).length;
            const r1 = (v) => (Math.round(v * 10) / 10).toLocaleString();
            return (
              <div className="fixed inset-0 z-[160] flex items-center justify-center bg-black/40" onClick={() => setYearPts(null)}>
                <div className="bg-white rounded-2xl shadow-2xl w-[56rem] max-w-[96vw] max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
                  <div className="px-5 py-3.5 border-b border-gray-100 flex items-center gap-3">
                    <button type="button" onClick={() => setYearPts(y => y - 1)} className="w-7 h-7 rounded-full border border-gray-300 text-gray-600 hover:bg-gray-50">‹</button>
                    <h3 className="text-base font-bold text-gray-900">📊 {yearPts}년 측정 포인트</h3>
                    <button type="button" onClick={() => setYearPts(y => y + 1)} className="w-7 h-7 rounded-full border border-gray-300 text-gray-600 hover:bg-gray-50">›</button>
                    <span className="text-xs text-gray-400">월을 누르면 그 달 달력으로 이동합니다</span>
                    <button type="button" onClick={() => setYearPts(null)} className="ml-auto text-gray-400 hover:text-gray-700 text-lg px-2">✕</button>
                  </div>
                  <div className="overflow-auto px-5 py-3">
                    <table className="w-full text-sm border border-gray-200">
                      <thead className="bg-gray-50 text-xs text-gray-500">
                        <tr>
                          <th className="px-2 py-2 text-left font-medium w-16">월</th>
                          {cols.map(c => <th key={c.k} className="px-2 py-2 text-right font-medium"><span className="inline-flex items-center gap-1"><span className={`w-2 h-2 rounded-full ${c.dot}`} />{c.name}</span></th>)}
                          <th className="px-2 py-2 text-right font-semibold text-gray-700">합계</th>
                          <th className="px-2 py-2 text-right font-semibold text-amber-700" title="일정 사이 이동 + 포인트 측정 + 같은 일정 안 포인트 사이 이동(사이드바 ⚙에서 기준 변경)">⏱ 예상 소요</th>
                          <th className="px-2 py-2 text-right font-medium w-16">측정일</th>
                        </tr>
                      </thead>
                      <tbody>
                        {months.map(({ m, st }) => {
                          const byK = Object.fromEntries(st.rows.map(r => [r.k, r.v]));
                          return (
                            <tr key={m} onClick={() => { setYear(yearPts); onYearChange?.(yearPts); setMonth(m); setYearPts(null); }}
                              className={`border-t border-gray-100 cursor-pointer hover:bg-blue-50 ${yearPts === year && m === month ? 'bg-blue-50/60' : ''} ${st.total ? '' : 'text-gray-300'}`}>
                              <td className="px-2 py-1.5 font-medium">{m}월</td>
                              {cols.map(c => <td key={c.k} className="px-2 py-1.5 text-right tabular-nums">{(byK[c.k] || 0).toLocaleString()}</td>)}
                              <td className="px-2 py-1.5 text-right tabular-nums font-semibold">{st.total.toLocaleString()}</td>
                              <td className="px-2 py-1.5 text-right tabular-nums text-amber-800 whitespace-nowrap">{st.minutes ? fmtMin(st.minutes) : '0'}</td>
                              <td className="px-2 py-1.5 text-right tabular-nums text-gray-500">{st.totalDays}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                      <tfoot className="text-sm">
                        <tr className="border-t-2 border-gray-300 bg-gray-50 font-bold">
                          <td className="px-2 py-2">연 합계</td>
                          {cols.map(c => <td key={c.k} className="px-2 py-2 text-right tabular-nums">{c.v.toLocaleString()}</td>)}
                          <td className="px-2 py-2 text-right tabular-nums">{ys.total.toLocaleString()}</td>
                          <td className="px-2 py-2 text-right tabular-nums text-amber-800 whitespace-nowrap">{fmtMin(ys.minutes)}</td>
                          <td className="px-2 py-2 text-right tabular-nums text-gray-500">{ys.totalDays}</td>
                        </tr>
                        <tr className="border-t border-gray-200 text-gray-700" title="측정이 있는 달 수로 나눈 한 달 평균">
                          <td className="px-2 py-1.5">월 평균</td>
                          {cols.map(c => <td key={c.k} className="px-2 py-1.5 text-right tabular-nums">{activeMonths ? r1(c.v / activeMonths) : 0}</td>)}
                          <td className="px-2 py-1.5 text-right tabular-nums font-semibold">{activeMonths ? r1(ys.total / activeMonths) : 0}</td>
                          <td className="px-2 py-1.5 text-right tabular-nums text-amber-800 whitespace-nowrap">{activeMonths ? fmtMin(ys.minutes / activeMonths) : '0'}</td>
                          <td className="px-2 py-1.5 text-right text-[11px] text-gray-400">{activeMonths}개월</td>
                        </tr>
                        <tr className="border-t border-gray-200 text-gray-700" title="그 종류를 측정한 날 수로 나눈 하루 평균">
                          <td className="px-2 py-1.5">일 평균</td>
                          {cols.map(c => <td key={c.k} className="px-2 py-1.5 text-right tabular-nums">{c.days ? r1(c.v / c.days) : 0}<span className="text-[10px] text-gray-400 ml-0.5">/{c.days}일</span></td>)}
                          <td className="px-2 py-1.5 text-right tabular-nums font-semibold">{ys.totalDays ? r1(ys.total / ys.totalDays) : 0}</td>
                          <td className="px-2 py-1.5 text-right tabular-nums text-amber-800 whitespace-nowrap">{ys.totalDays ? fmtMin(ys.minutes / ys.totalDays) : '0'}</td>
                          <td className="px-2 py-1.5 text-right text-[11px] text-gray-400">{ys.totalDays}일</td>
                        </tr>
                      </tfoot>
                    </table>
                    <p className="text-[11px] text-gray-400 mt-2">월 평균은 측정이 있는 달 수로, 일 평균은 그 종류를 측정한 날 수로 나눈 값입니다. 달력 칸의 포인트 칩과 같은 기준(임시일정 포함, 용수 제외)입니다.</p>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* AHU plan — 날짜를 선택하면 일정확인창이 사이드바 공간을 온전히 쓰도록 숨긴다 */}
          {!selectedDay && ahuTasks.length > 0 && (
            <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
              <div className="px-4 py-2.5 border-b border-gray-100 bg-gray-50">
                <p className="text-xs font-semibold text-gray-600">🔧 AHU 계획</p>
              </div>
              <div className="divide-y divide-gray-50 max-h-52 overflow-y-auto">
                {ahuTasks.map((t, i) => (
                  <div key={i} className="flex items-center gap-2 px-4 py-2.5">
                    <span className={`text-sm shrink-0 ${t.done ? 'text-green-500' : 'text-gray-300'}`}>{t.done ? '✓' : '○'}</span>
                    <div className="flex-1 min-w-0">
                      <span className={`text-sm block truncate ${t.done ? 'text-gray-400 line-through' : 'text-gray-700'}`}>{t.ahuName}</span>
                      <span className="text-xs text-gray-400">{t.month}월 · 올해 {t.nth}번째</span>
                    </div>
                    <span className={`text-xs px-1.5 py-0.5 rounded-full shrink-0 ${
                      t.done ? 'bg-green-100 text-green-600' :
                      t.month === month ? 'bg-yellow-100 text-yellow-700' :
                      t.month > month ? 'bg-blue-50 text-blue-500' : 'bg-gray-100 text-gray-400'
                    }`}>{t.done ? '완료' : t.month === month ? '이번달' : `${t.month}월`}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        </div>
          );
        })()}
      </div>

      {/* Monitoring progress — 이번 달 측정 일정을 구역별로 묶어 완료 현황을 보여준다.
          달력 아래 전체 너비로 배치. 항목을 클릭하면 해당 날짜를 선택하고, 우측
          일정확인창과 달력의 해당 날짜 셀이 잠깐 빨갛게 깜빡여 어디인지 바로 보여준다. */}
      {showMonPopup && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[150] p-4" onClick={() => setShowMonPopup(false)}>
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg max-h-[85vh] flex flex-col overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="px-4 py-2.5 border-b border-gray-100 bg-gray-50 flex items-center justify-between shrink-0">
              <p className="text-xs font-semibold text-gray-600">📋 모니터링 현황</p>
              <div className="flex items-center gap-2">
                <span className={`text-xs font-bold ${monCompleteRate === 100 ? 'text-green-600' : 'text-blue-600'}`}>{monCompleteRate}%</span>
                <button onClick={() => setShowMonPopup(false)} className="text-gray-400 hover:text-gray-700 text-lg leading-none">✕</button>
              </div>
            </div>
            <div className="px-4 pt-3 shrink-0">
              <div className="w-full bg-gray-100 rounded-full h-2 mb-2 overflow-hidden">
                <div className={`h-2 rounded-full ${monCompleteRate === 100 ? 'bg-green-500' : 'bg-blue-500'}`} style={{ width: `${monCompleteRate}%` }} />
              </div>
              <p className="text-xs text-gray-500 mb-2">이번 달 {countedRows.length}건 중 {monthDoneRows.length}건 완료{monitorRows.length > countedRows.length ? ` · 분기 등 다른 달 측정 ${monitorRows.length - countedRows.length}건은 건수에서 제외` : ''}</p>
            </div>
            <div className="flex border-b border-gray-100 shrink-0">
              {[
                { key: 'all', label: `전체 ${countedRows.length}` },
                { key: 'done', label: `측정완료 ${monthDoneRows.length}` },
                { key: 'pending', label: `예정 ${monthPendingRows.length}` },
              ].map(t => (
                <button
                  key={t.key}
                  onClick={() => setMonTab(t.key)}
                  className={`flex-1 py-1.5 text-[11px] font-medium border-b-2 -mb-px transition-colors ${
                    monTab === t.key ? 'border-blue-500 text-blue-600' : 'border-transparent text-gray-400 hover:text-gray-600'
                  }`}
                >{t.label}</button>
              ))}
            </div>
            <div className="divide-y divide-gray-50 overflow-y-auto flex-1">
              {monTabZoneGroups.length === 0 ? (
                <p className="px-4 py-4 text-xs text-gray-400 text-center">해당 항목이 없습니다.</p>
              ) : monTabZoneGroups.map(g => (
                <div key={g.zone.id} className="px-4 py-2.5">
                  {editingZoneNameId === g.zone.id ? (
                    <input
                      autoFocus
                      className="text-xs font-medium text-gray-800 border border-blue-400 rounded px-1.5 py-0.5 mb-1.5 w-full focus:outline-none"
                      value={editingZoneName}
                      onChange={e => setEditingZoneName(e.target.value)}
                      onClick={e => e.stopPropagation()}
                      onKeyDown={e => { if (e.key === 'Enter') renameZoneGroup(g.zone, editingZoneName); if (e.key === 'Escape') setEditingZoneNameId(null); }}
                      onBlur={() => renameZoneGroup(g.zone, editingZoneName)}
                    />
                  ) : (
                    <p
                      className="text-xs font-medium text-gray-700 mb-1.5 truncate cursor-text"
                      title="더블클릭하여 구역명 수정"
                      onDoubleClick={() => { if (requireAdmin()) { setEditingZoneNameId(g.zone.id); setEditingZoneName(g.zone.name); } }}
                    >
                      <GradeBadge color={gradeBtnColor(g.zone.grade)} grade={g.zone.grade} />{g.zone.name}<ZonePtBadges zone={g.zone} />
                    </p>
                  )}
                  <div className="flex flex-wrap gap-1.5">
                    {g.occurrences.map((occ, i) => {
                      const isDone = completions.has(`${g.zone.id}_${occ.measurement.num}`);
                      return (
                        <button
                          key={`${occ.zone.id}-${occ.measurement.num}-${i}`}
                          onClick={() => { flashItem(occ); setShowMonPopup(false); }}
                          className={`text-[11px] px-1.5 py-0.5 rounded border flex items-center gap-1 transition-colors ${
                            isDone ? 'bg-green-100 border-green-500 text-green-800 hover:bg-green-200' : 'bg-gray-50 border-gray-200 text-gray-500 hover:bg-gray-100'
                          } ${flashTarget?.zoneId === occ.zone.id && flashTarget?.num === occ.measurement.num ? 'flash-highlight' : ''}`}
                          title={`${g.zone.name}[${g.zone.grade}] · ${occ.ds}${isDone ? ' [완료]' : ''}${zonePtTip(g.zone)}`}
                        >
                          <span>{isDone ? '✓' : '○'}</span>
                          <span className="font-medium">{occ.monthIdx}/{occ.monthTotal}</span>
                          <span className={isDone ? 'text-green-700/80' : 'text-gray-400'}>{occ.ds.slice(2).replace(/-/g, '/')}</span>
                          <span className={isDone ? 'text-green-700/80' : 'text-gray-400'}>#{occ.measurement.num}/{totalCount(occ.zone)}</span>
                          {occ.measurement.spanMonths > 1 && (
                            <span className="text-[9px] px-1 rounded bg-indigo-50 text-indigo-500 font-medium">
                              {occ.measurement.spanMonths === 3 ? '분기' : occ.measurement.spanMonths === 6 ? '반기' : occ.measurement.spanMonths === 12 ? '연' : `${occ.measurement.spanMonths}개월`}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {overtimeTip && (() => {
        const { ot, date, team = [] } = overtimeTip;
        const teamLine = (r) => [
          r.leave && ({ annual: '연차', am: '오전반차', pm: '오후반차' }[r.leave] || r.leave),
          r.early > 0 && `조출 ${r.early}시간`,
          r.hours > 0 && `연장 ${r.hours}시간`,
          (r.workStart || r.workEnd) && `특근 ${r.workStart || '?'}~${r.workEnd || '?'}`,
        ].filter(Boolean).join(' · ');
        return (
          <div className="fixed z-[180] pointer-events-none w-64 bg-gray-900 text-gray-100 rounded-xl shadow-2xl border border-gray-700 overflow-hidden"
            style={{ left: overtimeTip.x, top: overtimeTip.flip ? overtimeTip.top : overtimeTip.y, transform: overtimeTip.flip ? 'translateY(-100%)' : undefined }}>
            <div className="px-3 py-2 border-b border-gray-700 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold">{ot ? '조출 · 연장 · 휴가 기록' : '조출 · 연장 · 휴가 기록하기'}</span>
              <span className="text-[10px] text-gray-500">{date}</span>
            </div>
            <div className="px-3 py-2 text-xs">
              {ot ? (
                <>
                  {ot.leave && <div className="mb-1.5"><span className="text-[11px] font-semibold px-1.5 py-0.5 rounded-md border bg-red-500/20 text-red-300 border-red-400/40">{LEAVE_LABEL[ot.leave]}</span></div>}
                  {(ot.workStart || ot.workEnd) && (
                    <div className="mb-1.5">
                      <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded-md border bg-red-500/20 text-red-300 border-red-400/40">특근 {ot.workStart || '?'}~{ot.workEnd || '?'}</span>
                      {ot.memo && <p className="mt-1 text-gray-200 whitespace-pre-wrap break-words">{ot.memo}</p>}
                    </div>
                  )}
                  {(ot.early > 0 || ot.earlyMemo) && (
                    <div className="mb-1.5">
                      <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded-md border bg-sky-500/20 text-sky-200 border-sky-400/40">조출 {ot.early > 0 ? `${ot.early}시간` : ''}</span>
                      {ot.earlyMemo && <p className="mt-1 text-gray-200 whitespace-pre-wrap break-words">{ot.earlyMemo}</p>}
                    </div>
                  )}
                  {(ot.hours > 0 || (ot.memo && !(ot.workStart || ot.workEnd))) && (
                    <div>
                      <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded-md border bg-amber-500/20 text-amber-200 border-amber-400/40">연장 {ot.hours > 0 ? `${ot.hours}시간` : ''}</span>
                      {ot.memo && !(ot.workStart || ot.workEnd) && <p className="mt-1 text-gray-200 whitespace-pre-wrap break-words">{ot.memo}</p>}
                    </div>
                  )}
                </>
              ) : (
                <p className="text-gray-300">눌러서 조출·연장·연차·반차를 기록하세요.</p>
              )}
              {team.length > 0 && (
                <div className={`${ot ? 'mt-2 pt-2 border-t border-gray-700' : 'mt-1.5'}`}>
                  <p className="text-[10px] text-gray-400 mb-1">👥 팀원</p>
                  {team.map(r => (
                    <div key={r.id} className="mb-1">
                      <p className="text-gray-100"><b className="font-semibold">{r.username}</b> <span className="text-gray-300">{teamLine(r)}</span>
                        {r.teamName && <span className="ml-1 text-[10px] text-gray-500">· {r.teamName}</span>}
                        {r.byAdmin && <span className="ml-1 text-[10px] text-amber-400">(관리자 입력{r.enteredBy ? ` · ${r.enteredBy}` : ''})</span>}</p>
                      {r.earlyMemo && <p className="text-[11px] text-gray-400 whitespace-pre-wrap break-words">조출: {r.earlyMemo}</p>}
                      {r.memo && <p className="text-[11px] text-gray-400 whitespace-pre-wrap break-words">{r.memo}</p>}
                    </div>
                  ))}
                </div>
              )}
              <p className="mt-1.5 text-[10px] text-gray-500">{ot ? '클릭하여 수정 · ' : ''}내 기록은 이 PC에만 저장됩니다</p>
            </div>
          </div>
        );
      })()}

      {hoverTip && (() => {
        const { zone, measurement, isDone, mine, noPts } = hoverTip;
        const who = assigneeLabel(zone.id, measurement.num);
        const combined = isCombinedCat(zone.category);
        const major = getMajorCat(zone.category);
        // 포인트 배지는 달력 칸과 같이 2행: 1행 부유균·낙하균·표면균·부유입자, 2행 질소·압축(통합 대분류)
        const majorShort = { '질소가스': '질소', '압축공기': '압축' };
        const ptRow1 = combined ? [] : [
          { k: 'f', name: '부유균', v: zone.points_float, cls: 'bg-blue-500/20 text-blue-200 border-blue-400/40' },
          { k: 'l', name: '낙하균', v: zone.points_fall, cls: 'bg-orange-500/20 text-orange-200 border-orange-400/40' },
          { k: 's', name: '표면균', v: zone.points_surface, cls: 'bg-green-500/20 text-green-200 border-green-400/40' },
          { k: 'p', name: '부유입자', v: zone.points_particle, cls: 'bg-pink-500/20 text-pink-200 border-pink-400/40' },
        ].filter(b => (b.v || 0) > 0);
        const ptRow2 = combined && (zone.points_float || 0) > 0
          ? [{ k: 'c', name: majorShort[major] || major, v: zone.points_float, cls: ({ '질소가스': 'bg-purple-500/20 text-purple-200 border-purple-400/40', '압축공기': 'bg-yellow-500/20 text-yellow-200 border-yellow-400/40', '용수': 'bg-teal-500/20 text-teal-200 border-teal-400/40' })[major] || 'bg-gray-500/20 text-gray-200 border-gray-400/40' }]
          : [];
        const hasPtBadges = ptRow1.length + ptRow2.length > 0;
        const flags = [
          isDone && { t: '완료', cls: 'bg-green-500/20 text-green-300' },
          !isDone && measurement.isFirst && { t: '첫 측정', cls: 'bg-emerald-500/20 text-emerald-300' },
          !isDone && measurement.isLast && { t: '마지막 측정', cls: 'bg-red-500/20 text-red-300' },
          mine && { t: '내 담당', cls: 'bg-indigo-500/25 text-indigo-200' },
          measurement.spanMonths > 1 && { t: measurement.spanMonths === 3 ? '분기' : measurement.spanMonths === 6 ? '반기' : measurement.spanMonths === 12 ? '연' : `${measurement.spanMonths}개월`, cls: 'bg-indigo-500/20 text-indigo-300' },
        ].filter(Boolean);
        return (
          <div className="fixed z-[180] pointer-events-none w-72 bg-gray-900 text-gray-100 rounded-xl shadow-2xl border border-gray-700 overflow-hidden"
            style={{ left: hoverTip.x, top: hoverTip.flip ? hoverTip.top : hoverTip.y, transform: hoverTip.flip ? 'translateY(-100%)' : undefined }}>
            <div className="px-3 py-2 border-b border-gray-700">
              {/* 단계(P1/P2/P3/유지)만 검은 버튼, 이름은 일반 글자 */}
              {/* 툴팁에서는 이름이 길어도 생략하지 않고 줄바꿈해 전부 보여준다 */}
              <span className="block text-xs font-semibold text-gray-100 break-words">
                <GradeBadge color={gradeBtnColor(zone.grade)} grade={zone.grade} onDark />{zone.name} [{measurement.num}/{totalCount(zone) || measurement.num}]
              </span>
              {flags.length > 0 && (
                <div className="flex flex-wrap gap-1 mt-1.5">
                  {flags.map(f => <span key={f.t} className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full ${f.cls}`}>{f.t}</span>)}
                </div>
              )}
            </div>
            <div className="px-3 py-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <span className="text-gray-500">측정일</span>
              <span className="text-gray-100 font-medium">{format(measurement.date, 'yyyy-MM-dd')}</span>
              <span className="text-gray-500">회차</span>
              <span className="text-gray-100 font-medium">{measurement.num}/{totalCount(zone) || measurement.num}회</span>
              {who && (<><span className="text-gray-500">담당자</span><span className="text-gray-100 font-medium">{who}</span></>)}
            </div>
            <div className="px-3 pb-2.5">
              <p className="text-[10px] text-gray-500 mb-1">측정 포인트</p>
              {hasPtBadges ? (
                <div className="flex flex-col gap-1">
                  {ptRow1.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {ptRow1.map(b => (
                        <span key={b.k} className={`text-[11px] font-semibold px-1.5 py-0.5 rounded-md border ${b.cls}`}>{b.name} {b.v}</span>
                      ))}
                    </div>
                  )}
                  {ptRow2.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {ptRow2.map(b => (
                        <span key={b.k} className={`text-[11px] font-semibold px-1.5 py-0.5 rounded-md border ${b.cls}`}>{b.name} {b.v}</span>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded-md border bg-red-500/20 text-red-300 border-red-400/40">{noPts ? '포인트 입력 필요' : '포인트 없음'}</span>
              )}
            </div>
          </div>
        );
      })()}

      {showCalibPopup && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[150] p-4" onClick={() => setShowCalibPopup(false)}>
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-md max-h-[85vh] flex flex-col overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="px-4 py-2.5 border-b border-gray-100 bg-gray-50 flex items-center justify-between shrink-0">
              <p className="text-xs font-semibold text-gray-600">🔧 이번 달 교정 예정</p>
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-orange-600">{calibThisMonthCount}건</span>
                <button onClick={() => setShowCalibPopup(false)} className="text-gray-400 hover:text-gray-700 text-lg leading-none">✕</button>
              </div>
            </div>
            <div className="divide-y divide-gray-50 overflow-y-auto flex-1">
              {calibMonthItems.length === 0 ? (
                <p className="px-4 py-4 text-xs text-gray-400 text-center">이번 달 교정 예정이 없습니다.</p>
              ) : calibMonthItems.map(c => (
                <button key={`${c.id}-${c._date}`} type="button"
                  onClick={() => { setShowCalibPopup(false); onJumpToCalibration?.(c.id); }}
                  className="w-full text-left px-4 py-3 hover:bg-gray-50"
                  title="교정관리의 해당 기기로 이동">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-semibold text-gray-800 truncate">{c.name}</p>
                    <span className="text-xs text-gray-400 shrink-0">{c._date.slice(5).replace('-', '/')}</span>
                  </div>
                  <p className="text-xs text-gray-400 mt-0.5">S/N: {c.sn || '-'}</p>
                  <p className={`text-xs font-bold mt-1 ${
                    differenceInDays(parseISO(c.next_calib_date), today) < 0 ? 'text-red-600' : 'text-orange-500'
                  }`}>{dDayText(c.next_calib_date)}</p>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

export default CalendarView;

// 표로보기: 이번 달 측정 일정 목록 (더블클릭으로 완료 처리)
const PT_TYPES = [
  { key: 'float', label: '부', cls: 'text-blue-600' },
  { key: 'fall', label: '낙', cls: 'text-orange-600' },
  { key: 'surface', label: '표', cls: 'text-green-600' },
  { key: 'particle', label: '입', cls: 'text-pink-600' },
];
// 등급(P1·P2·P3·유지)을 일정 이름 앞에 검은 배경 버튼 모양으로 표시 — 예: [P1]31호기
// onDark(일정 툴팁)에서만 "유지관리"를 전체 이름으로, 그 외에는 "유지"로 줄여 보인다.
function GradeBadge({ grade, size, onDark, color }) {
  if (!grade) return null;
  return (
    <span className={`cal-grade-btn inline-flex items-center align-middle ${onDark ? 'bg-black border border-gray-500' : 'bg-gray-900'} font-bold rounded leading-none mr-1 ${size === 'md' ? 'text-[11px] px-1.5 py-1' : 'text-[9px] px-1 py-0.5'}`} style={{ color: color || '#ffffff' }}>{!onDark && grade === '유지관리' ? '유지' : grade}</span>
  );
}

const MAJOR_PT = { '질소가스': { label: '질', cls: 'text-purple-600' }, '압축공기': { label: '압', cls: 'text-yellow-700' } };

// 구역 1건의 포인트 breakdown 스팬들 (통합 대분류는 하나로, 그 외 부/낙/표/입)
function zonePtSpans(zone) {
  if (isCombinedCat(zone.category)) {
    const m = MAJOR_PT[getMajorCat(zone.category)] || { label: getMajorCat(zone.category).slice(0, 1), cls: 'text-purple-600' };
    const v = zone.points_float || 0;
    return v > 0 ? [<span key="c" className={`text-[11px] ${m.cls}`}>{m.label}{v}</span>] : [<span key="c" className="text-[11px] text-gray-300">—</span>];
  }
  const sp = PT_TYPES.map(t => {
    const v = zone[`points_${t.key}`] || 0;
    return v > 0 ? <span key={t.key} className={`text-[11px] ${t.cls}`}>{t.label}{v}</span> : null;
  }).filter(Boolean);
  return sp.length ? sp : [<span key="0" className="text-[11px] text-gray-300">—</span>];
}

// 포인트 컬럼 정의 — 질소/압축은 별도 컬럼(통합값), 부/낙/표/입자는 비-가스 값
const PT_CLS = { float: 'text-blue-600', fall: 'text-orange-600', surface: 'text-green-600', particle: 'text-pink-600', nitro: 'text-purple-600', comp: 'text-yellow-700' };
function ptValue(zone, key) {
  const major = getMajorCat(zone.category);
  if (key === 'nitro') return major === '질소가스' ? (zone.points_float || 0) : 0;
  if (key === 'comp') return major === '압축공기' ? (zone.points_float || 0) : 0;
  return isCombinedCat(zone.category) ? 0 : (zone[`points_${key}`] || 0);
}
// 툴팁용 포인트 요약 — "부유균 3 · 낙하균 2 · 표면균 4 · 부유입자 1" (통합 대분류는 질소/압축 하나)
const PT_FULL = { float: '부유균', fall: '낙하균', surface: '표면균', particle: '부유입자' };
// 모니터링 현황 구역 이름 옆의 포인트 수 버튼 — 달력 칩과 같은 색(부=파랑, 낙=주황, 표=초록, 입자=분홍, 질소=보라, 압축=노랑)
const PT_BADGE = { float: ['부', 'bg-blue-50 text-blue-700'], fall: ['낙', 'bg-orange-50 text-orange-700'], surface: ['표', 'bg-green-50 text-green-700'], particle: ['입자', 'bg-pink-50 text-pink-700'] };
function ZonePtBadges({ zone }) {
  let list;
  if (isCombinedCat(zone.category)) {
    const major = getMajorCat(zone.category);
    const v = zone.points_float || 0;
    const [ab, cls] = major === '질소가스' ? ['질소', 'bg-purple-100 text-purple-700'] : major === '압축공기' ? ['압축', 'bg-yellow-100 text-yellow-700'] : [major, 'bg-gray-100 text-gray-600'];
    list = v > 0 ? [{ k: 'c', ab, cls, v }] : [];
  } else {
    list = Object.entries(PT_BADGE).map(([k, [ab, cls]]) => ({ k, ab, cls, v: zone[`points_${k}`] || 0 })).filter(x => x.v > 0);
  }
  if (list.length === 0) return <span className="ml-1.5 text-[10px] font-bold text-red-500" title="측정 포인트가 입력되지 않았습니다">포인트 미입력</span>;
  return (
    <span className="ml-1.5 inline-flex items-center gap-0.5 align-middle" title={zonePtTip(zone).trim()}>
      {list.map(x => <span key={x.k} className={`text-[10px] leading-none font-semibold px-1 py-0.5 rounded tabular-nums ${x.cls}`}>{x.ab}{x.v}</span>)}
    </span>
  );
}
function zonePtTip(zone) {
  let parts;
  if (isCombinedCat(zone.category)) {
    const v = zone.points_float || 0;
    parts = v > 0 ? [`${getMajorCat(zone.category)} ${v}`] : [];
  } else {
    parts = Object.entries(PT_FULL).map(([k, name]) => [name, zone[`points_${k}`] || 0]).filter(([, v]) => v > 0).map(([name, v]) => `${name} ${v}`);
  }
  return `\n포인트: ${parts.length ? parts.join(' · ') : '미입력'}`;
}
const SCHED_COL_META = {
  date: { label: '날짜', w: 92, align: 'left' },
  dow: { label: '요일', w: 48, align: 'center' },
  zone: { label: '구분', w: 230, align: 'left' },
  num: { label: '회차', w: 70, align: 'center' },
  float: { label: '부', w: 50, align: 'center', pt: true },
  fall: { label: '낙', w: 50, align: 'center', pt: true },
  surface: { label: '표', w: 50, align: 'center', pt: true },
  particle: { label: '입자', w: 56, align: 'center', pt: true },
  nitro: { label: '질소', w: 56, align: 'center', pt: true },
  comp: { label: '압축', w: 56, align: 'center', pt: true },
  assignee: { label: '담당자', w: 84, align: 'center' },
  status: { label: '상태', w: 64, align: 'center' },
};
const SCHED_DEFAULT_ORDER = ['date', 'dow', 'zone', 'num', 'float', 'fall', 'surface', 'particle', 'nitro', 'comp', 'assignee', 'status'];
const PT_KEYS = ['float', 'fall', 'surface', 'particle', 'nitro', 'comp'];

function ScheduleTable({ rows, completions, assignees = {}, adminUnlocked, memberNames = [], onAssign, year, month, getChipStyle, gradeBtnColor, onToggleDone }) {
  const DOW = ['일', '월', '화', '수', '목', '금', '토'];
  const [colW, setColW] = useState(() => {
    try { const s = JSON.parse(localStorage.getItem('em-sched-table-cols')); if (s && typeof s === 'object') return s; } catch { /* ignore */ }
    return {};
  });
  const [colOrder, setColOrder] = useState(() => {
    try {
      const s = JSON.parse(localStorage.getItem('em-sched-table-order'));
      if (Array.isArray(s)) { const valid = s.filter(k => SCHED_COL_META[k]); SCHED_DEFAULT_ORDER.forEach(k => { if (!valid.includes(k)) valid.push(k); }); return valid; }
    } catch { /* ignore */ }
    return [...SCHED_DEFAULT_ORDER];
  });
  const [dragKey, setDragKey] = useState(null);
  useEffect(() => { try { localStorage.setItem('em-sched-table-cols', JSON.stringify(colW)); } catch { /* ignore */ } }, [colW]);
  useEffect(() => { try { localStorage.setItem('em-sched-table-order', JSON.stringify(colOrder)); } catch { /* ignore */ } }, [colOrder]);

  const width = k => colW[k] ?? SCHED_COL_META[k].w;
  function startResize(e, key) {
    e.preventDefault(); e.stopPropagation();
    const startX = e.clientX, startW = width(key);
    const onMove = ev => setColW(prev => ({ ...prev, [key]: Math.max(32, startW + ev.clientX - startX) }));
    const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); };
    document.addEventListener('mousemove', onMove); document.addEventListener('mouseup', onUp);
  }
  function reorder(fromKey, toKey) {
    if (!fromKey || fromKey === toKey) return;
    setColOrder(prev => { const arr = prev.filter(k => k !== fromKey); const ti = arr.indexOf(toKey); if (ti < 0) return prev; arr.splice(ti, 0, fromKey); return arr; });
  }

  // 날짜별 그룹 + 컬럼별 합계
  const dayGroups = [];
  let cur = null;
  rows.forEach(r => {
    if (!cur || cur.ds !== r.ds) { cur = { ds: r.ds, items: [], sum: {} }; PT_KEYS.forEach(k => cur.sum[k] = 0); dayGroups.push(cur); }
    cur.items.push(r);
    PT_KEYS.forEach(k => { cur.sum[k] += ptValue(r.zone, k); });
  });

  const cellBase = 'px-2 py-1.5 border border-gray-100 text-xs';

  // 셀 렌더 (컬럼 key별)
  function bodyCell(key, ctx) {
    const { zone, measurement, ri, g, dow, dowCls } = ctx;
    const done = completions.has(`${zone.id}_${measurement.num}`);
    const meta = SCHED_COL_META[key];
    const alignCls = meta.align === 'left' ? '' : 'text-center';
    if (key === 'date') return <td key={key} className={`${cellBase} font-semibold ${dowCls}`}>{ri === 0 ? g.ds : ''}</td>;
    if (key === 'dow') return <td key={key} className={`${cellBase} text-center font-semibold ${dowCls}`}>{ri === 0 ? DOW[dow] : ''}</td>;
    if (key === 'zone') return <td key={key} className={`${cellBase} truncate`}><span className={`inline-flex items-center max-w-full px-1 py-0.5 rounded ${done ? 'cal-done line-through opacity-60' : ''}`} style={getChipStyle(zone.category, zone.grade)}><GradeBadge color={gradeBtnColor?.(zone.grade)} grade={zone.grade} /><span className="truncate">{zone.name}</span></span></td>;
    if (key === 'num') { const total = totalCount(zone) || measurement.num; const numCls = measurement.isFirst ? 'text-green-600' : measurement.isLast ? 'text-red-600' : 'text-gray-700'; return <td key={key} className={`${cellBase} text-center font-bold ${numCls}`}>{measurement.num}/{total}회</td>; }
    if (key === 'assignee') {
      const ak = `${zone.id}_${measurement.num}`;
      const who = assignees[ak] || '';
      // 균/부유입자를 따로 배정한 건은 "균 A · 입자 B"로 보여준다(바꾸려면 완료 창에서)
      const mi = assignees[`${ak}:micro`], pa = assignees[`${ak}:particle`];
      const split = [mi && `균 ${mi}`, pa && `입자 ${pa}`].filter(Boolean);
      const label = mi && pa && mi === pa ? mi : [who, ...split].filter(Boolean).join(' · ');
      // 관리자는 표에서 바로 배정할 수 있게 한다 — 한 달치를 하나씩 팝업으로
      // 여는 것은 번거롭기 때문. 그 외에는 배정된 이름만 보인다.
      if (!adminUnlocked || split.length > 0) {
        return <td key={key} className={`${cellBase} text-center text-[11px] leading-tight ${label ? 'text-gray-700' : 'text-gray-300'}`} title={split.length ? '균/부유입자별 담당자는 완료 창(더블클릭)에서 바꿉니다' : undefined}>{label || '—'}</td>;
      }
      return (
        <td key={key} className={`${cellBase} text-center p-0`}>
          <select value={who} onChange={e => onAssign?.(zone.id, measurement.num, e.target.value)}
            onDoubleClick={e => e.stopPropagation()}
            className={`w-full bg-transparent px-1 py-1 text-xs outline-none cursor-pointer ${who ? 'text-gray-700' : 'text-gray-300'}`}>
            <option value="">—</option>
            {memberNames.map(n => <option key={n} value={n}>{n}</option>)}
          </select>
        </td>
      );
    }
    if (key === 'status') return <td key={key} className={`${cellBase} text-center`}><span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${done ? 'cal-done-badge bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500'}`}>{done ? '완료' : '예정'}</span></td>;
    // 포인트 컬럼
    const v = ptValue(zone, key);
    return <td key={key} className={`${cellBase} ${alignCls} ${v > 0 ? PT_CLS[key] + ' font-medium' : 'text-gray-300'}`}>{v || 0}</td>;
  }
  function sumCell(key, g) {
    if (key === 'dow') return <td key={key} className={`${cellBase} border-gray-200 text-center text-indigo-700 font-bold`}>합계</td>;
    if (key === 'zone') return <td key={key} className={`${cellBase} border-gray-200 text-right text-gray-500`}>{g.items.length}건</td>;
    if (PT_KEYS.includes(key)) return <td key={key} className={`${cellBase} border-gray-200 text-center font-bold ${g.sum[key] > 0 ? PT_CLS[key] : 'text-gray-300'}`}>{g.sum[key]}</td>;
    return <td key={key} className={`${cellBase} border-gray-200`}></td>;
  }

  return (
    <div className="print-unlock overflow-auto max-h-[calc(100vh-220px)]">
      <table className="text-sm border-collapse" style={{ tableLayout: 'fixed', width: colOrder.reduce((s, k) => s + width(k), 0) }}>
        <colgroup>{colOrder.map(k => <col key={k} style={{ width: width(k) }} />)}</colgroup>
        <thead className="sticky top-0 z-10">
          <tr className="bg-gray-100 text-xs text-gray-600">
            {colOrder.map(key => {
              const meta = SCHED_COL_META[key];
              return (
                <th key={key}
                  onDragOver={e => { if (dragKey) e.preventDefault(); }}
                  onDrop={e => { const fk = e.dataTransfer.getData('col'); if (fk) { e.preventDefault(); reorder(fk, key); } setDragKey(null); }}
                  className={`relative px-2 py-2 font-semibold border border-gray-200 ${meta.align === 'left' ? 'text-left' : 'text-center'} ${meta.pt ? PT_CLS[key] : ''} ${dragKey === key ? 'opacity-40' : ''}`}>
                  <span draggable
                    onDragStart={e => { e.dataTransfer.setData('col', key); e.dataTransfer.effectAllowed = 'move'; setDragKey(key); }}
                    onDragEnd={() => setDragKey(null)}
                    className="cursor-move select-none" title="드래그하여 순서 변경">{meta.label}</span>
                  <span onMouseDown={e => startResize(e, key)} draggable={false} onDragStart={e => e.preventDefault()}
                    className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize hover:bg-blue-400/50" style={{ transform: 'translateX(50%)' }} title="드래그하여 너비 조절" />
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr><td colSpan={colOrder.length} className="px-3 py-8 text-center text-sm text-gray-400 border border-gray-200">{year}년 {month}월 예정된 측정 일정이 없습니다.</td></tr>
          )}
          {dayGroups.map(g => {
            const d = new Date(g.ds + 'T00:00:00');
            const dow = d.getDay();
            const dowCls = dow === 0 ? 'text-red-500' : dow === 6 ? 'text-blue-500' : 'text-gray-600';
            return (
              <Fragment key={g.ds}>
                {g.items.map(({ zone, measurement }, ri) => {
                  const done = completions.has(`${zone.id}_${measurement.num}`);
                  return (
                    <tr key={`${zone.id}_${measurement.num}`}
                      onDoubleClick={() => onToggleDone(zone, measurement)}
                      className={`cursor-pointer hover:bg-blue-50/40 ${done ? 'cal-done-row bg-green-50/40' : ''}`}
                      title="더블클릭으로 완료 처리">
                      {colOrder.map(key => bodyCell(key, { zone, measurement, ri, g, dow, dowCls }))}
                    </tr>
                  );
                })}
                <tr className="bg-indigo-50 font-semibold">
                  {colOrder.map(key => sumCell(key, g))}
                </tr>
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
