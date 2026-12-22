import { useState, useEffect, useRef, useMemo } from 'react';
import { fetchWeeklyDuty, fetchWeeklyBoard, saveWeeklyBoard, syncAfterChange, fetchZones, fetchHolidays, fetchBlockedDates, fetchScheduleConfig, fetchTempSchedules, fetchTeamRecords, fetchBoardDone, setBoardDone, saveWeeklyDuty, fetchBoardNotes, saveBoardNote, deleteBoardNote, fetchBoardStages, setBoardStage, fetchMyTasks, saveMyTask, deleteMyTask, fetchUsagePoints, upsertUsagePoint, fetchGroups } from '../lib/api';
import { buildHolidayMap, setScheduleConfig, totalCount } from '../lib/schedule';
import { mergeScheduleConfig, buildZoneOrderRank, buildScheduleByDate, monitoringButtons, isWaterZone } from '../lib/monitoringDay';
import { boardTasksOn, scheduleLabel, ROTATION_UNITS, rotationState, rotationPool, rotationLabel, fmtDate } from '../lib/boardRotation';

// 개인별 업무표(예전 TEST 메뉴) — 직원 목록을 가로 칸으로 펼친 뒤
// 업무 버튼을 끌어다(드래그 앤 드롭) 근무자에게 배치한다. 배치된 업무마다 기한과 진행상태를 입력하고,
// 근무자마다 색이 달라 누구 업무인지 한눈에 보인다. 나중에 주간근무와 합치거나 바꿀 수 있도록
// 배치 내용은 따로(weeklyBoard) 저장한다. 수정은 관리자만 할 수 있고, 나머지 계정은 보기만 한다.
// 업무마다 로테이션(🔄)을 켤 수 있다 — 정한 주기마다 담당이 다른 인원에게 순차 또는 무작위로 자동으로 넘어간다
// (계산 규칙은 lib/boardRotation.js). 로테이션 업무는 배치 목록이 아니라 주기에 따라 자리가 정해진다.
//   board = { tasks: [{ id, name, kind, rotation? }], assignments: { '<직원>': [taskId] },
//             progress: { '<직원>': { '<taskId>': { due, status, period? } } } }

// 근무자별 색(Tailwind가 클래스를 찾을 수 있게 전체 이름으로 적는다)
const WORKER_COLORS = [
  { head: 'bg-blue-600 text-white',    col: 'border-blue-300 bg-blue-50/60',       chip: 'bg-blue-100 border-blue-400 text-blue-900',       dot: 'bg-blue-500',    over: 'border-blue-600 bg-blue-100' },
  { head: 'bg-emerald-600 text-white', col: 'border-emerald-300 bg-emerald-50/60', chip: 'bg-emerald-100 border-emerald-400 text-emerald-900', dot: 'bg-emerald-500', over: 'border-emerald-600 bg-emerald-100' },
  { head: 'bg-amber-500 text-white',   col: 'border-amber-300 bg-amber-50/60',     chip: 'bg-amber-100 border-amber-400 text-amber-900',     dot: 'bg-amber-500',   over: 'border-amber-600 bg-amber-100' },
  { head: 'bg-purple-600 text-white',  col: 'border-purple-300 bg-purple-50/60',   chip: 'bg-purple-100 border-purple-400 text-purple-900',  dot: 'bg-purple-500',  over: 'border-purple-600 bg-purple-100' },
  { head: 'bg-rose-600 text-white',    col: 'border-rose-300 bg-rose-50/60',       chip: 'bg-rose-100 border-rose-400 text-rose-900',        dot: 'bg-rose-500',    over: 'border-rose-600 bg-rose-100' },
  { head: 'bg-cyan-600 text-white',    col: 'border-cyan-300 bg-cyan-50/60',       chip: 'bg-cyan-100 border-cyan-400 text-cyan-900',        dot: 'bg-cyan-500',    over: 'border-cyan-600 bg-cyan-100' },
  { head: 'bg-lime-600 text-white',    col: 'border-lime-300 bg-lime-50/60',       chip: 'bg-lime-100 border-lime-400 text-lime-900',        dot: 'bg-lime-500',    over: 'border-lime-600 bg-lime-100' },
  { head: 'bg-orange-600 text-white',  col: 'border-orange-300 bg-orange-50/60',   chip: 'bg-orange-100 border-orange-400 text-orange-900',  dot: 'bg-orange-500',  over: 'border-orange-600 bg-orange-100' },
];
const KIND_LABEL = { daily: '매일', weekly: '주간', monthly: '월간', '': '직접 추가' };
const KIND_SHORT = { daily: '일일', weekly: '주간', monthly: '월간', '': '기타' };
const KIND_BADGE = { daily: 'bg-sky-100 text-sky-700 border-sky-300', weekly: 'bg-violet-100 text-violet-700 border-violet-300', monthly: 'bg-rose-100 text-rose-700 border-rose-300', '': 'bg-gray-100 text-gray-500 border-gray-300' };
// 환경모니터링 측정 종류별 색 — 월별 모니터링 일정 달력의 포인트 칩(부·낙·표·입자·질소·압축·용수)과 같은 색
const TONE_CLS = {
  float: 'bg-blue-50 text-blue-700', fall: 'bg-orange-50 text-orange-700', surface: 'bg-green-50 text-green-700', particle: 'bg-pink-50 text-pink-700',
  gas: 'bg-purple-100 text-purple-700', comp: 'bg-yellow-100 text-yellow-700', water: 'bg-teal-100 text-teal-700', name: 'bg-gray-100 text-gray-700',
};
// 환경모니터링 버튼 내용: 구역 이름 + 측정 종류별 색 칩("부유균 7개" 파랑, "낙하균 5개" 주황 …)
function EmLabel({ b }) {
  if (!b.segs || b.segs.length === 0) {
    return b.tone && b.tone !== 'name' ? <span className={`px-1.5 py-0.5 rounded text-[13px] ${TONE_CLS[b.tone]}`}>{b.name || b.label}</span> : <>{b.name || b.label}</>;
  }
  return (
    <>
      <span>{b.name}</span>
      {b.segs.map((x, i) => <span key={i} className={`px-1.5 py-0.5 rounded text-[12px] font-semibold ${TONE_CLS[x.tone] || TONE_CLS.name}`}>{x.text}</span>)}
    </>
  );
}
// 완료한 업무 칩의 빗금(대각선 줄무늬) 배경
const HATCH = { backgroundImage: 'repeating-linear-gradient(135deg, rgba(22,163,74,0.22) 0 5px, transparent 5px 10px)' };
const DOW_NAMES = ['일', '월', '화', '수', '목', '금', '토'];
const DOW = DOW_NAMES;
// 일별 보기: 달력 표시 설정과 무관하게, 마감기한 없는 기타 업무는 매일, 마감기한이 있는 기타 업무는 마감일까지 계속(미완료면 지난 뒤에도 오늘까지)
const dayOpts = () => ({ ignoreFlag: true, includeUndated: true, untilDue: true });
const KIND_ORDER = ['daily', 'weekly', 'monthly', ''];
// 비주기 업무의 세부 구분과 진행 단계 — 적격성평가·청구서는 각자(담당자) 단계를 고르고, 마지막 단계에 이르면 끝난 것으로 본다
const CAT_LABEL = { qual: '적격성평가', calib: '교정', bill: '청구서' };
const CAT_BADGE = { qual: 'bg-indigo-100 text-indigo-700 border-indigo-300', calib: 'bg-teal-100 text-teal-700 border-teal-300', bill: 'bg-pink-100 text-pink-700 border-pink-300' };
const CAT_STAGES = {
  qual: ['대기', '계획서 작성 중', '계획서 완료', '시험 예정', '보고서 작성 중', '보고서 완료'],
  bill: ['견적서 발행', '청구서 작성', '교정/발송 대기', '계산서 발행', '지불품의서 작성'],
};
// 단계 이름을 바꾸기 전에 저장된 값은 새 이름으로 읽는다
const LEGACY_STAGE = { '계획서 작성': '계획서 작성 중', '보고서 작성': '보고서 작성 중', '시험 대기중': '시험 예정', '시험 진행 중': '시험 예정' };
const TEST_STAGE = '시험 예정'; // 이 단계를 고르면 시험 예정일을 입력받아 제목 옆에 빨간 글씨로 보여준다
const testMd = (ds) => { const d = new Date(`${ds}T00:00:00`); return `${d.getMonth() + 1}/${d.getDate()}(${'일월화수목금토'[d.getDay()]})`; };
// 업무별 진행상황 항목의 담당자 목록(예전 단일 담당자 값도 함께 읽는다)
const upAssignees = (u) => (Array.isArray(u?.assignees) ? u.assignees : u?.assignee ? [u.assignee] : []);
const badgeShort = (t) => (t.kind ? KIND_SHORT[t.kind] : t.cat ? CAT_LABEL[t.cat] : KIND_SHORT['']);
const badgeCls = (t) => (t.kind ? KIND_BADGE[t.kind] : t.cat ? CAT_BADGE[t.cat] : KIND_BADGE['']);
const stFinalCls = (stage, cat) => (stage === CAT_STAGES[cat][CAT_STAGES[cat].length - 1] ? 'bg-green-600 text-white border-green-600' : 'bg-white text-gray-700 border-gray-300');
const kindValue = (t) => t.kind || (t.cat ? `cat:${t.cat}` : '');
const STATUS = [['todo', '대기'], ['doing', '진행중'], ['done', '완료']];
const STATUS_CLS = { todo: 'bg-white text-gray-500 border-gray-300', doing: 'bg-blue-600 text-white border-blue-600', done: 'bg-green-600 text-white border-green-600' };
let uid = 0;
const newTaskId = () => `bt${Date.now()}_${uid++}`;
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// 주간근무에 있는 업무(매일·주간·월간)를 업무 버튼 형태로 바꾼다. 아이디는 wd_<원래 업무 id>라
// 여러 번 가져와도 같은 업무는 같은 아이디로 중복되지 않는다. 담당자 배정은 가져오지 않는다.
function dutyTasksOf(duty) {
  if (!duty) return [];
  const pick = (list, kind) => (Array.isArray(list) ? list : []).filter(t => t?.id && String(t.name || '').trim())
    .map(t => ({ id: `wd_${t.id}`, name: String(t.name).trim(), kind, showOnCalendar: false, ...(t.alarmTime ? { alarmTime: t.alarmTime } : {}) }));
  return [...pick(duty.dailyTasks, 'daily'), ...pick(duty.weeklyTasks, 'weekly'), ...pick(duty.monthlyTasks, 'monthly')];
}

// 마감까지 남은 날: D-3 / D-DAY / D+2(지남). 7일 이내 노랑, 마감일·지남 빨강, 완료는 회색.
// 오늘부터 기한까지 남은 날 수(지났으면 음수)
const daysLeft = (due) => Math.round((new Date(due + 'T00:00:00') - new Date(todayStr() + 'T00:00:00')) / 86400000);
// 업무별 진행상황의 단계(미완료·진행중·완료) — 예전 단계 이름은 새 단계로 읽는다
const upStageOf = (u) => ({ '신청': '미완료', '접수': '미완료', '보류': '미완료', '조사 중': '진행중', '조치 중': '진행중' }[u?.progress] || (['미완료', '진행중', '완료'].includes(u?.progress) ? u.progress : '미완료'));
function dueLabel(due, status) {
  if (!due) return null;
  const diff = Math.round((new Date(due + 'T00:00:00') - new Date(todayStr() + 'T00:00:00')) / 86400000);
  const text = diff === 0 ? 'D-DAY' : diff > 0 ? `D-${diff}` : `D+${-diff}`;
  if (status === 'done') return { text, cls: 'text-gray-400 bg-gray-50 border-gray-200' };
  if (diff < 0) return { text, cls: 'text-white bg-red-600 border-red-600', overdue: true }; // 기한이 지났으면 진한 빨강으로 강조
  if (diff <= 1) return { text, cls: 'text-red-600 bg-red-50 border-red-300' }; // 하루 전(D-1)부터 빨강
  if (diff <= 7) return { text, cls: 'text-orange-700 bg-orange-100 border-orange-300' }; // 일주일 전부터 주황
  return { text, cls: 'text-gray-500 bg-white/70 border-gray-300' };
}

export default function TestBoard({ adminUnlocked, currentMember, onOpenPage, onAddUsageTask }) {
  const [staff, setStaff] = useState(null);
  const [duty, setDuty] = useState(null);
  const [board, setBoard] = useState({ tasks: [], assignments: {}, progress: {}, monAssign: {}, emAssign: {}, order: {} });
  const [overCol, setOverCol] = useState(null);
  const [overPalette, setOverPalette] = useState(false);
  const [notice, setNotice] = useState(null);
  const [tip, setTip] = useState(null); // { id, who, x, y, up } — 업무 칩 위에 마우스를 올렸을 때의 안내
  // 확인 창: 브라우저 기본 confirm()은 Electron(Windows)에서 닫힌 뒤 입력칸이 먹통이 되는 일이 있어 화면 안의 확인 창을 쓴다
  const [confirmDlg, setConfirmDlg] = useState(null); // { message, onYes }
  const askConfirm = (message, onYes) => setConfirmDlg({ message, onYes });
  // 예정업무 항목들(모든 날짜 공통) + 작성/수정 창 { id|null, text }
  const [notes, setNotes] = useState([]);
  const [noteDlg, setNoteDlg] = useState(null);
  const [doneOpen, setDoneOpen] = useState(true); // 완료 목록 펼침
  const [stages, setStages] = useState([]); // 진행 단계 [{ id:'업무|근무자', taskId, who, stage }]
  const [myTasks, setMyTasks] = useState([]); // 개인이 직접 추가한 업무 [{ id, who, name, cat, due, note }]
  const [ups, setUps] = useState([]); // 업무별 진행상황 항목 — 담당자로 지정된 건을 근무자 칸의 '담당 업무'로 보여준다
  const [testDlg, setTestDlg] = useState(null); // { who, taskId, name, date } — '시험 예정' 단계의 시험 예정일 입력 창
  const [myDlg, setMyDlg] = useState(null); // { id|null, who, draft } — 개인 업무 추가/수정 창
  const [staffDlg, setStaffDlg] = useState(null); // { input } — 직원 관리 창
  const [kindMenu, setKindMenu] = useState(null); // { id, x, y } — 업무 버튼 구분 선택 메뉴
  const [taskDlg, setTaskDlg] = useState(null); // { id|null(새 업무), draft } — 업무 상세 창
  const [doneList, setDoneList] = useState([]); // 완료 표시 [{ id:'날짜|업무|근무자', date, taskId, who, done }]
  const clickTimer = useRef(null); // 한 번 클릭(상세 열기)과 더블클릭(완료 표시) 구분용
  const [leaves, setLeaves] = useState([]); // 같은 팀(관리자는 전체)이 공유한 휴가 기록 [{ username, date, leave }]
  // [환경모니터링] 구역: 월별 모니터링 일정(구역별 측정 일정)을 읽어 와서 고른 날짜의 일정을 버튼으로 보여준다.
  const [mon, setMon] = useState({ zones: [], holidayDefs: [], blocked: [], temps: [] });
  const [monDate, setMonDate] = useState(todayStr()); // 화면 전체의 기준 날짜
  const [distFilter, setDistFilter] = useState('none'); // 업무배분 필터: 'all' 전체보기 / 'none' 미분배만(기본) / 'done' 완료만
  const [viewMode, setViewMode] = useState('day'); // 'day' 일별 보기 / 'all' 전체 보기
  const monYear = parseInt(monDate.slice(0, 4));
  const monHolidays = useMemo(() => buildHolidayMap(mon.holidayDefs, monYear - 1, monYear + 1), [mon.holidayDefs, monYear]);
  const monByDate = useMemo(() => {
    const avoid = { ...monHolidays };
    mon.blocked.forEach(d => { if (!avoid[d]) avoid[d] = '일정비우기'; });
    // 달력과 같은 날짜가 되도록 월별 모니터링(용수 제외)과 용수 구역을 따로 계산해 합친다(휴일 분산·그룹 묶기 기준이 같아야 함)
    const nonWater = mon.zones.filter(z => !isWaterZone(z)), water = mon.zones.filter(z => isWaterZone(z));
    const a = buildScheduleByDate(nonWater, avoid, buildZoneOrderRank(nonWater), mon.groups || []);
    const b = buildScheduleByDate(water, avoid, buildZoneOrderRank(water));
    Object.entries(b).forEach(([d, arr]) => { a[d] = [...(a[d] || []), ...arr]; });
    return a;
  }, [mon, monHolidays]);
  const monTempByDate = useMemo(() => {
    const m = {};
    mon.temps.forEach(t => { if (t?.date) (m[t.date] = m[t.date] || []).push(t); });
    return m;
  }, [mon.temps]);
  const saveTimer = useRef(null);
  const seeded = useRef(false);

  const adminRef = useRef(adminUnlocked);
  useEffect(() => { adminRef.current = adminUnlocked; }, [adminUnlocked]);
  function loadMonitoring() {
    Promise.all([fetchZones(), fetchHolidays(), fetchBlockedDates(), fetchScheduleConfig(), fetchTempSchedules(), fetchGroups().catch(() => [])]).then(([zones, holidayDefs, blocked, cfg, temps, groups]) => {
      setScheduleConfig(mergeScheduleConfig(cfg)); // 일정 계산 함수가 읽는 주기 설정
      setMon({
        zones: (zones || []).map(z => z.category === '청정등급' ? { ...z, category: '공조' } : z),
        holidayDefs: holidayDefs || [], blocked: [...(blocked || [])], temps: temps || [], groups: Array.isArray(groups) ? groups : [],
      });
    }).catch(() => {});
  }
  function load() {
    loadMonitoring();
    fetchBoardDone().then(l => setDoneList(Array.isArray(l) ? l : [])).catch(() => {});
    fetchBoardNotes().then(l => setNotes(Array.isArray(l) ? l : [])).catch(() => {});
    fetchBoardStages().then(l => setStages(Array.isArray(l) ? l : [])).catch(() => {});
    fetchMyTasks().then(l => setMyTasks(Array.isArray(l) ? l : [])).catch(() => {});
    fetchUsagePoints().then(l => setUps(Array.isArray(l) ? l : [])).catch(() => {});
    fetchTeamRecords().then(r => setLeaves(Array.isArray(r?.records) ? r.records : [])).catch(() => {});
    Promise.all([fetchWeeklyDuty().catch(() => null), fetchWeeklyBoard().catch(() => null)]).then(([d, b]) => {
      setDuty(d || null);
      setStaff(Array.isArray(d?.staff) ? d.staff : []);
      const loadedBoard = { tasks: b?.tasks || [], assignments: b?.assignments || {}, progress: b?.progress || {}, monAssign: b?.monAssign || {}, emAssign: b?.emAssign || {}, order: b?.order || {} };
      // 처음 열었는데 업무 버튼이 하나도 없으면(관리자) 주간근무 업무를 자동으로 채워 저장한다.
      if (!seeded.current && adminRef.current && loadedBoard.tasks.length === 0 && dutyTasksOf(d).length > 0) {
        seeded.current = true;
        commit({ ...loadedBoard, tasks: dutyTasksOf(d) });
      } else {
        setBoard(loadedBoard);
      }
    });
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, []);
  useEffect(() => {
    if (!window.electronAPI?.onDataChanged) return;
    return window.electronAPI.onDataChanged(() => load());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => () => { if (saveTimer.current) clearTimeout(saveTimer.current); }, []);

  function flash(text, isError) { setNotice({ text, isError }); setTimeout(() => setNotice(null), 2500); }

  // 바뀔 때마다 잠깐 모았다가 한 번에 저장·공유한다.
  function commit(next) {
    setBoard(next);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(async () => {
      try {
        const r = await saveWeeklyBoard(next);
        if (r && r.ok === false) { flash(r.error || '저장 실패', true); load(); return; }
        syncAfterChange();
      } catch (e) { flash('저장 실패: ' + e.message, true); }
    }, 500);
  }
  function guard() { if (!adminUnlocked) { flash('관리자로 로그인해야 수정할 수 있습니다.', true); return false; } return true; }

  // "주간근무 업무 가져오기" — 아직 가져오지 않은 업무만 추가한다.
  function importFromDuty() {
    const have = new Set(board.tasks.map(t => t.id));
    const add = dutyTasksOf(duty).filter(t => !have.has(t.id));
    if (add.length === 0) { flash('가져올 새 업무가 없습니다.'); return; }
    commit({ ...board, tasks: [...board.tasks, ...add] });
    flash(`주간근무 업무 ${add.length}개를 가져왔습니다.`);
  }

  // 업무 상세 창 — 새 업무(id 없음) 또는 기존 업무를 열어 이름·구분·알림시간·메모·로테이션을 입력/수정한다.
  const defaultRot = () => ({ on: false, unit: 'week', every: 1, mode: 'sequential', start: fmtDate(new Date()), first: '', pool: [], seed: 1, overrides: {} });
  function openTask(task) {
    setTip(null);
    if (!task && !guard()) return;
    const r = task?.rotation;
    setTaskDlg({
      id: task?.id || null,
      draft: {
        name: task?.name || '', kind: task?.kind || '', cat: task?.cat || '', alarmTime: task?.alarmTime || '', note: task?.note || '',
        backups: [...(task?.backups || [])],
        showCal: task ? task.showOnCalendar !== false : false, // 새 업무는 월별 일정 표시를 끈 상태가 기본
        curWorker: '',
        assign: task ? staff.filter(w => (board.assignments[w] || []).includes(task.id)) : [],
        due: task?.due || '', dow: task?.dow, monthDay: task?.monthDay, weekdaysOnly: task?.weekdaysOnly,
        rot: r ? { ...r, pool: [...(r.pool || [])], overrides: { ...(r.overrides || {}) } } : defaultRot(),
      },
    });
  }
  function saveTask() {
    const { id, draft } = taskDlg;
    const name = draft.name.trim();
    if (!name || !guard()) return;
    const cur = id ? board.tasks.find(t => t.id === id) : null;
    const taskId = id || newTaskId();
    const fields = {
      name, kind: draft.kind, cat: !draft.kind && draft.cat ? draft.cat : undefined, alarmTime: draft.kind && draft.alarmTime ? draft.alarmTime : undefined, due: !draft.kind && draft.due ? draft.due : undefined, note: draft.note.trim() ? draft.note : undefined,
      // 구분에 맞는 주기 값만 남긴다(기본값이면 저장하지 않는다)
      backups: draft.backups?.length ? draft.backups : undefined,
      showOnCalendar: draft.showCal === false ? false : undefined, // 기본은 표시
      dow: draft.kind === 'weekly' && draft.dow != null && draft.dow !== 1 ? draft.dow : undefined,
      monthDay: draft.kind === 'monthly' && draft.monthDay != null && draft.monthDay !== 'edge' ? draft.monthDay : undefined,
      weekdaysOnly: draft.kind === 'daily' && draft.weekdaysOnly === false ? false : undefined,
    };
    setTaskDlg(null);
    let tasks = cur ? board.tasks.map(t => t.id === id ? { ...t, ...fields } : t) : [...board.tasks, { id: taskId, ...fields }];
    const assignments = { ...board.assignments };
    let progress = board.progress;
    const rd = draft.rot;
    const wasOn = !!cur?.rotation?.on;
    let msg = '';
    // 배치 체크박스 반영(로테이션을 쓰지 않을 때): 체크 해제된 사람은 배치와 진행 기록을 함께 정리한다.
    const applyChecked = (list) => {
      progress = { ...board.progress };
      staff.forEach(w => {
        const has = (assignments[w] || []).includes(taskId), want = list.includes(w);
        if (want && !has) assignments[w] = [...(assignments[w] || []), taskId];
        if (!want && has) {
          assignments[w] = assignments[w].filter(x => x !== taskId);
          if (progress[w]?.[taskId]) { const { [taskId]: _d, ...rest } = progress[w]; progress[w] = rest; } // eslint-disable-line no-unused-vars
        }
      });
    };
    if (!rd.on) {
      if (wasOn && draft.assign.length === 0) {
        // 로테이션을 끄고 따로 고른 사람이 없으면 지금 담당자에게 일반 배치로 남긴다.
        const now = rotationState(cur, staff)?.worker;
        if (now) applyChecked([now]);
        msg = '로테이션을 껐습니다. 지금 담당자에게 일반 배치로 남았습니다.';
      } else {
        applyChecked(draft.assign);
        if (wasOn) msg = '로테이션을 껐습니다.';
      }
      if (wasOn) tasks = tasks.map(t => { if (t.id !== taskId) return t; const { rotation: _r, ...rest } = t; return rest; }); // eslint-disable-line no-unused-vars
    } else {
      // 새로 켤 때: 체크한(배치된) 첫 사람을 1주기 담당으로 삼고, 일반 배치는 로테이션이 대신한다.
      const placed = staff.filter(w => draft.assign.includes(w));
      const pool = rotationPool({ rotation: rd }, staff);
      const first = wasOn ? (rd.first || cur.rotation.first) : (placed.find(w => pool.includes(w)) || pool[0] || '');
      const rotation = { ...rd, on: true, first, every: Math.max(1, parseInt(rd.every) || 1), seed: wasOn ? (rd.seed || 1) : (1 + Math.floor(Math.random() * 2147483000)) };
      if (wasOn) {
        // 이미 돌고 있는 로테이션을 고친 경우: 주기·순서·대상 인원이 바뀌어도 "지금 담당자"는 그대로 두고(또는 상세창에서
        // 고른 사람으로 바꾸고) 다음 순서가 그 사람부터 새 설정대로 이어지게 한다.
        const oldRs = rotationState(cur, staff);
        const keep = draft.curWorker || oldRs?.worker;
        const changed = ['unit', 'every', 'start', 'mode'].some(k => String(rd[k]) !== String(cur.rotation[k])) || JSON.stringify(rd.pool || []) !== JSON.stringify(cur.rotation.pool || []);
        if ((changed || (draft.curWorker && draft.curWorker !== oldRs?.worker)) && keep && staff.includes(keep)) {
          rotation.overrides = {};
          const ns = rotationState({ ...cur, rotation }, staff);
          if (ns && ns.worker !== keep) rotation.overrides = { [ns.k]: keep };
        }
      }
      tasks = tasks.map(t => t.id === taskId ? { ...t, rotation } : t);
      if (!wasOn) staff.forEach(w => { assignments[w] = (assignments[w] || []).filter(x => x !== taskId); });
      msg = `로테이션 설정을 저장했습니다 (${rotationLabel(rotation)}).`;
    }
    commit({ ...board, tasks, assignments, progress });
    if (msg) flash(msg);
  }
  function showTip(e, t, who) {
    const r = e.currentTarget.getBoundingClientRect();
    setTip({ id: t.id, who, x: Math.max(8, Math.min(r.left, window.innerWidth - 308)), y: r.bottom + 8, top: r.top - 8, up: r.bottom + 280 > window.innerHeight });
  }
  // 직원(근무자) 목록 저장 — 예전 주간근무 메뉴가 쓰던 같은 목록(weeklyDuty.staff)을 그대로 고친다.
  async function saveStaff(names, okMsg) {
    if (!guard()) return;
    if (!duty) { flash('직원 목록을 아직 불러오지 못했습니다. 잠시 후 다시 시도하세요.', true); return; }
    const next = { ...duty, staff: names };
    try {
      const r = await saveWeeklyDuty(next);
      if (r && r.ok === false) { flash(r.error || '저장하지 못했습니다', true); return; }
      setDuty(next); setStaff(names);
      syncAfterChange().catch(() => {});
      if (okMsg) flash(okMsg);
    } catch { flash('직원 목록을 저장하지 못했습니다', true); }
  }
  // 구분 변경(업무 버튼 앞 배지에서 고른다). 주기·마감기한 값은 지우지 않고 남겨 두어 되돌리면 그대로 쓸 수 있다.
  function setKind(id, kind) {
    setKindMenu(null);
    if (!guard()) return;
    // 'cat:qual' 처럼 오면 비주기 업무의 세부 구분(적격성평가·교정·청구서)
    const patch = kind.startsWith('cat:') ? { kind: '', cat: kind.slice(4) } : { kind, cat: undefined };
    commit({ ...board, tasks: board.tasks.map(x => x.id === id ? { ...x, ...patch } : x) });
  }
  // 업무 버튼 오른쪽 ✕: 업무를 지우지 않고 근무자에게 배정된 것을 모두 뺀다(로테이션 업무는 로테이션도 함께 끈다).
  // 업무 자체를 지우려면 업무 상세창의 '삭제'를 쓴다.
  function clearAssignments(t) {
    if (!guard()) return;
    const who = workersOf(t.id);
    if (who.length === 0) { flash('배정된 근무자가 없습니다.'); return; }
    askConfirm(`"${t.name}"의 배정(${who.join(', ')})을 모두 해제할까요?${t.rotation?.on ? '\n로테이션도 함께 꺼집니다.' : ''}\n업무 버튼은 그대로 남습니다.`, () => {
      const assignments = {}, progress = {};
      Object.entries(board.assignments).forEach(([w, ids]) => { assignments[w] = ids.filter(x => x !== t.id); });
      Object.entries(board.progress).forEach(([w, per]) => { const { [t.id]: _drop, ...rest } = per || {}; progress[w] = rest; }); // eslint-disable-line no-unused-vars
      const tasks = t.rotation?.on ? board.tasks.map(x => { if (x.id !== t.id) return x; const { rotation: _r, ...rest } = x; return rest; }) : board.tasks; // eslint-disable-line no-unused-vars
      commit({ ...board, tasks, assignments, progress });
      flash('배정을 모두 해제했습니다.');
    });
  }
  function removeTask(id) {
    if (!guard()) return;
    askConfirm('이 업무 버튼을 삭제할까요? 근무자에게 배치된 것과 기한·진행상태도 함께 사라집니다.', () => {
      const assignments = {}, progress = {};
      Object.entries(board.assignments).forEach(([who, ids]) => { assignments[who] = ids.filter(x => x !== id); });
      Object.entries(board.progress).forEach(([who, per]) => { const { [id]: _drop, ...rest } = per || {}; progress[who] = rest; }); // eslint-disable-line no-unused-vars
      commit({ ...board, tasks: board.tasks.filter(t => t.id !== id), assignments, progress });
    });
  }
  // 기한·진행상태 입력. 로테이션 업무는 "이번 주기" 기록으로 남기고(주기가 바뀌면 자동으로 새로 시작), 같은
  // 업무의 다른 사람 기록은 정리한다.
  function setProgress(who, taskId, patch) {
    if (!guard()) return;
    const task = board.tasks.find(t => t.id === taskId);
    const rs = task?.rotation?.on ? rotationState(task, staff, viewD) : null;
    const cur = rs ? prOf(task, who, rs) : ((board.progress[who] || {})[taskId] || { due: '', status: 'todo' });
    const entry = { ...cur, ...patch, ...(rs ? { period: rs.k } : {}) };
    delete entry.auto;
    const progress = { ...board.progress };
    if (rs) Object.keys(progress).forEach(w => { if (w !== who && progress[w]?.[taskId]) { const { [taskId]: _d, ...rest } = progress[w]; progress[w] = rest; } }); // eslint-disable-line no-unused-vars
    progress[who] = { ...(progress[who] || {}), [taskId]: entry };
    commit({ ...board, progress });
    if (patch.status && task && !task.kind) writeDone('*', taskId, who, patch.status === 'done', { name: task.name, kind: '' }); // 기타 업무의 완료 상태와 함께 맞춘다
  }
  // ── 완료 표시(더블클릭) ──
  // 각자 본인 업무표의 업무를 더블클릭하면 완료/해제된다(관리자는 누구 것이든). 매일·주간·월간 업무는 그 날짜별로,
  // 비주기(기타) 업무는 날짜와 관계없이('*') 한 번 완료하면 완료로 남는다.
  async function writeDone(date, taskId, who, done, meta = {}) {
    const id = `${date}|${taskId}|${who}`;
    const doneAt = todayStr(); // 완료 표시를 한 날짜 — 완료 목록에 남는다
    // 구분(적격성평가·교정·청구서)도 함께 남긴다 — 나중에 업무를 지워도 완료 목록에 원래 구분이 보이게
    const cat = meta.cat ?? (taskById.get(taskId)?.cat || '');
    setDoneList(list => [...list.filter(x => x.id !== id), { id, date, taskId, who, done, doneAt, name: meta.name || '', kind: meta.kind || '', cat, updatedAt: new Date().toISOString() }]);
    try {
      const r = await setBoardDone({ date, taskId, who, done, doneAt, name: meta.name || '', kind: meta.kind || '', cat });
      if (!r?.ok) { flash(r?.error || '완료 표시를 저장하지 못했습니다', true); fetchBoardDone().then(l => setDoneList(Array.isArray(l) ? l : [])).catch(() => {}); return; }
      syncAfterChange().catch(() => {});
    } catch { flash('완료 표시를 저장하지 못했습니다', true); }
  }
  function toggleDone(who, date, taskId, cur, meta) {
    // 비주기적 업무(개인 업무 포함)의 완료 표시는 관리자만 한다 — 담당자가 더블클릭해도 아무 일도 일어나지 않는다
    if (date === '*' && !adminUnlocked) return;
    if (!(adminUnlocked || currentMember?.username === who)) { flash('본인의 업무만 완료 표시할 수 있습니다.', true); return; }
    writeDone(date, taskId, who, !cur, meta);
  }
  // ── 진행 단계(적격성평가·청구서)와 개인 업무 ──
  // 단계는 담당자 각자가 고른다(관리자는 누구 것이든). 마지막 단계에 이르면 끝난 것으로 보고 칩에 완료 표시(빗금)만 한다.
  const stageOf = (taskId, who, cat) => { const raw = stages.find(x => x.id === `${taskId}|${who}`)?.stage; return (raw && (LEGACY_STAGE[raw] || raw)) || CAT_STAGES[cat]?.[0] || ''; };
  // '시험 예정'일 때 입력한 시험 예정일(다른 단계로 넘어가면 표시하지 않는다)
  const testDateOf = (taskId, who) => { const r = stages.find(x => x.id === `${taskId}|${who}`); return r && (LEGACY_STAGE[r.stage] || r.stage) === TEST_STAGE ? (r.testDate || '') : ''; };
  async function changeStage(who, taskId, stage, testDate) {
    if (!(adminUnlocked || currentMember?.username === who)) { flash('본인의 업무만 진행 단계를 바꿀 수 있습니다.', true); return; }
    // '시험 예정'은 날짜를 먼저 받는다 — 창에서 입력하면 그때 저장한다
    if (stage === TEST_STAGE && !testDate) {
      setTestDlg({ who, taskId, name: taskById.get(taskId)?.name || '', date: testDateOf(taskId, who) || '' });
      return;
    }
    const id = `${taskId}|${who}`;
    const td = stage === TEST_STAGE ? testDate : '';
    setStages(list => [...list.filter(x => x.id !== id), { id, taskId, who, stage, ...(td ? { testDate: td } : {}), updatedAt: new Date().toISOString() }]);
    try {
      const r = await setBoardStage({ taskId, who, stage, testDate: td });
      if (!r?.ok) { flash(r?.error || '진행 단계를 저장하지 못했습니다', true); fetchBoardStages().then(l => setStages(Array.isArray(l) ? l : [])).catch(() => {}); return; }
      syncAfterChange().catch(() => {});
    } catch { flash('진행 단계를 저장하지 못했습니다', true); }
  }
  // 개인 업무 추가/수정/삭제 — 각자 자기 업무를(관리자는 누구 것이든)
  function openMy(t, who) {
    setTip(null);
    if (t) {
      const p = myTasks.find(x => x.id === t.id);
      if (!p || !(adminUnlocked || currentMember?.username === p.who)) return;
      setMyDlg({ id: p.id, who: p.who, draft: { name: p.name, cat: p.cat || '', due: p.due || '', note: p.note || '' } });
    } else {
      if (!(adminUnlocked || currentMember?.username === who)) return;
      setMyDlg({ id: null, who, draft: { name: '', cat: '', due: '', note: '' } });
    }
  }
  async function saveMy() {
    const { id, who, draft } = myDlg;
    if (!draft.name.trim()) return;
    setMyDlg(null);
    try {
      const r = await saveMyTask({ id, who, ...draft });
      if (!r?.ok) { flash(r?.error || '업무를 저장하지 못했습니다', true); return; }
      fetchMyTasks().then(l => setMyTasks(Array.isArray(l) ? l : [])).catch(() => {});
      syncAfterChange().catch(() => {});
    } catch { flash('업무를 저장하지 못했습니다', true); }
  }
  function removeMy(id) {
    askConfirm('이 업무를 삭제할까요?', async () => {
      try {
        const r = await deleteMyTask(id);
        if (!r?.ok) { flash(r?.error || '삭제하지 못했습니다', true); return; }
        setMyTasks(list => list.filter(x => x.id !== id));
        syncAfterChange().catch(() => {});
      } catch { flash('삭제하지 못했습니다', true); }
    });
  }

  // 예정업무 저장/삭제 — 업무처럼 버튼으로 하나씩(관리자만)
  async function saveNoteItem() {
    const { id, text, due } = noteDlg;
    if (!text.trim()) return;
    if (!guard()) return;
    setNoteDlg(null);
    try {
      const r = await saveBoardNote({ id, text, due });
      if (!r?.ok) { flash(r?.error || '예정업무를 저장하지 못했습니다', true); return; }
      fetchBoardNotes().then(l => setNotes(Array.isArray(l) ? l : [])).catch(() => {});
      syncAfterChange().catch(() => {});
    } catch { flash('예정업무를 저장하지 못했습니다', true); }
  }
  function removeNoteItem(id) {
    if (!guard()) return;
    askConfirm('이 예정업무를 삭제할까요?', async () => {
      try {
        const r = await deleteBoardNote(id);
        if (!r?.ok) { flash(r?.error || '삭제하지 못했습니다', true); return; }
        setNotes(list => list.filter(x => x.id !== id));
        syncAfterChange().catch(() => {});
      } catch { flash('삭제하지 못했습니다', true); }
    });
  }
  // 한 번 클릭 = 상세 열기(잠깐 기다렸다가), 더블클릭 = 완료 표시
  function chipClick(open) { if (clickTimer.current) clearTimeout(clickTimer.current); clickTimer.current = setTimeout(() => { clickTimer.current = null; open(); }, 260); }
  function chipDouble(toggle) { if (clickTimer.current) { clearTimeout(clickTimer.current); clickTimer.current = null; } toggle(); }

  // 한 사람·한 업무의 기한/진행상태. 로테이션 업무는 이번 주기에 입력한 것만 쓰고, 없으면 주기 끝날을
  // 기한으로 한 새 항목(대기)이다.
  function prOf(task, who, rs) {
    const stored = (board.progress[who] || {})[task.id];
    const base = task.rotation?.on && rs
      ? (stored && stored.period === rs.k ? stored : { due: rs.endDate, status: 'todo', auto: true })
      : (stored || { due: '', status: 'todo' });
    // 기타 업무의 마감기한은 업무 상세창에서 정한 값이 우선(없으면 예전에 칸에서 입력한 값/로테이션 주기 끝날)
    return !task.kind && task.due ? { ...base, due: task.due } : base;
  }

  // ── 로테이션 ── (설정은 업무 상세 창 안에서 한다)
  // 로테이션 업무를 다른 근무자 칸에 놓으면 "이번 주기"만 그 사람이 맡도록 바꾼다(다음 주기부터는 원래 순서).
  function overrideThisPeriod(task, who) {
    const rs = rotationState(task, staff, viewD);
    if (!rs || rs.worker === who) return;
    const rotation = { ...task.rotation, overrides: { ...(task.rotation.overrides || {}), [rs.k]: who } };
    commit({ ...board, tasks: board.tasks.map(t => t.id === task.id ? { ...t, rotation } : t) });
    flash(task.rotation.mode === 'random' ? `이번 주기(${rs.startDate.slice(5).replace('-', '/')}~${rs.endDate.slice(5).replace('-', '/')})는 ${who}님이 맡습니다.` : `이번 주기부터 ${who}님이 맡고, 다음 순서는 ${who}님 다음 사람부터 이어집니다.`);
  }

  // ── 드래그 앤 드롭 ──
  // 업무 버튼(palette)을 칸에 놓으면 그 근무자에게 배치(같은 업무를 여러 명에게도 가능),
  // 배치된 칩(placed)을 다른 칸에 놓으면 기한·진행상태와 함께 이동, 업무 영역에 놓으면 배치 해제.
  function startDrag(e, payload) {
    setTip(null);
    if (!adminUnlocked) { e.preventDefault(); return; }
    e.dataTransfer.effectAllowed = 'copyMove';
    e.dataTransfer.setData('text/plain', JSON.stringify(payload));
  }
  function readDrag(e) { try { return JSON.parse(e.dataTransfer.getData('text/plain')); } catch { return null; } }
  function dropOnStaff(e, who) {
    e.preventDefault(); setOverCol(null);
    const d = readDrag(e);
    if (d?.kind === 'my') { if (d.from !== who && guard()) moveMyTask(d.taskId, d.from, who); return; }
    if (d?.kind === 'up') { if (d.from !== who && guard()) moveUsageAssignee(d.upId, d.from, who); return; }
    if ((d?.kind === 'mon' || d?.kind === 'mon-placed') && d.mkey && d.date) {
      if (guard()) setMonAssign(d.date, d.mkey, { who, label: d.label, tip: d.tip });
      return;
    }
    if (!d?.taskId || !guard()) return;
    const dragged = board.tasks.find(t => t.id === d.taskId);
    if (dragged?.rotation?.on) { overrideThisPeriod(dragged, who); return; }
    const assignments = { ...board.assignments };
    const progress = { ...board.progress };
    if (d.kind === 'placed' && d.from && d.from !== who) {
      assignments[d.from] = (assignments[d.from] || []).filter(x => x !== d.taskId);
      const moved = (progress[d.from] || {})[d.taskId];
      if (moved) {
        const { [d.taskId]: _drop, ...rest } = progress[d.from]; // eslint-disable-line no-unused-vars
        progress[d.from] = rest;
        if (!(progress[who] || {})[d.taskId]) progress[who] = { ...(progress[who] || {}), [d.taskId]: moved };
      }
    }
    const cur = assignments[who] || [];
    assignments[who] = cur.includes(d.taskId) ? cur : [...cur, d.taskId];
    const next = { ...board, assignments, progress };
    commit(next);
    if (viewMode === 'day' && !boardTasksOn(next, staff, monDate, !!monHolidays[monDate], dayOpts()).some(i => i.id === d.taskId && i.workers.includes(who))) {
      flash('배치했습니다. 이 날짜에는 해당하지 않아 일별 보기에서는 보이지 않습니다(전체 보기에서 확인).');
    }
  }
  // 환경모니터링(EM) 일정 버튼 배치: 날짜·항목별로 한 명에게 배정(다른 사람 칸에 놓으면 이동)
  // 배치는 날짜가 아니라 모니터링 일정(구역·회차·종류)에 붙어 있어서, 달력에서 일정을 옮기거나 바꾸면 따라간다.
  // 예전(날짜 기준) 배치는 보이는 대로 일정에 연결해(emAssignAll) 이때 새 방식으로 저장하고 예전 것은 비운다.
  function setMonAssign(date, mkey, value) {
    const emAssign = { ...emAssignAll };
    if (value) emAssign[mkey] = value; else delete emAssign[mkey];
    commit({ ...board, emAssign, monAssign: {} });
  }
  // 개인이 추가한 비주기 업무를 다른 근무자에게 옮긴다(관리자). 고른 진행 단계·시험 예정일도 함께 옮긴다.
  async function moveMyTask(taskId, from, to) {
    const p = myTasks.find(x => x.id === taskId);
    if (!p) return;
    setMyTasks(list => list.map(x => (x.id === taskId ? { ...x, who: to } : x)));
    try {
      const r = await saveMyTask({ id: p.id, who: to, name: p.name, cat: p.cat || '', due: p.due || '', note: p.note || '' });
      if (!r?.ok) { flash(r?.error || '옮기지 못했습니다', true); fetchMyTasks().then(l => setMyTasks(Array.isArray(l) ? l : [])).catch(() => {}); return; }
      const st = stages.find(x => x.id === `${taskId}|${from}`);
      if (st?.stage) {
        const nid = `${taskId}|${to}`;
        setStages(list => [...list.filter(x => x.id !== nid), { ...st, id: nid, who: to }]);
        await setBoardStage({ taskId, who: to, stage: st.stage, testDate: st.testDate || '' });
      }
      syncAfterChange().catch(() => {});
      flash(`'${p.name}'을(를) ${to}님에게 옮겼습니다.`);
    } catch { flash('옮기지 못했습니다', true); }
  }
  // 담당 업무(업무별 진행상황)를 다른 근무자에게 옮긴다(관리자) — 담당자 목록에서 from을 빼고 to를 넣는다
  async function moveUsageAssignee(upId, from, to) {
    const u = ups.find(x => x.id === upId);
    if (!u) return;
    const cur = upAssignees(u);
    const next = [...cur.filter(n => n !== from), ...(cur.includes(to) ? [] : [to])];
    const updated = { ...u, assignees: next };
    setUps(list => list.map(x => (x.id === upId ? updated : x)));
    try {
      const saved = await upsertUsagePoint(updated);
      if (saved?.id) setUps(list => list.map(x => (x.id === upId ? saved : x)));
      syncAfterChange().catch(() => {});
      flash(`'${u.title || '업무'}' 담당자를 ${from} → ${to}(으)로 바꿨습니다.`);
    } catch { flash('담당자를 바꾸지 못했습니다', true); fetchUsagePoints().then(l => setUps(Array.isArray(l) ? l : [])).catch(() => {}); }
  }
  function dropOnPalette(e) {
    e.preventDefault(); setOverPalette(false);
    const d = readDrag(e);
    if (d?.kind === 'mon-placed') { if (guard()) setMonAssign(d.date, d.mkey, null); return; } // EM 버튼을 영역으로 돌려놓으면 배치 해제
    if (d?.kind !== 'placed' || !d.from) return;
    if (board.tasks.find(t => t.id === d.taskId)?.rotation?.on) { flash('로테이션 업무는 🔄 설정에서 끌 수 있습니다.', true); return; }
    unassign(d.from, d.taskId);
  }
  function unassign(who, taskId) {
    if (!guard()) return;
    const { [taskId]: _drop, ...rest } = board.progress[who] || {}; // eslint-disable-line no-unused-vars
    commit({ ...board, assignments: { ...board.assignments, [who]: (board.assignments[who] || []).filter(x => x !== taskId) }, progress: { ...board.progress, [who]: rest } });
  }

  if (staff === null) return <div className="p-6 text-sm text-gray-400">불러오는 중...</div>;
  // 개인이 직접 추가한 업무도 업무표에서는 보통 업무처럼 다룬다(비주기 업무, 담당은 만든 사람)
  const viewTasks = [...board.tasks, ...myTasks.map(p => ({ id: p.id, name: p.name, kind: '', cat: p.cat || '', due: p.due || '', note: p.note || '', owner: p.who, personal: true, showOnCalendar: false }))];
  const taskById = new Map(viewTasks.map(t => [t.id, t]));
  const viewBoard = { ...board, tasks: viewTasks, assignments: (() => { const a = { ...board.assignments }; myTasks.forEach(p => { a[p.who] = [...(a[p.who] || []), p.id]; }); return a; })() };
  const colorOf = (who) => WORKER_COLORS[Math.max(0, staff.indexOf(who)) % WORKER_COLORS.length];
  // 일별 보기에서는 고른 날짜 기준으로 로테이션 주기·담당을 계산한다
  const viewD = viewMode === 'day' ? new Date(monDate + 'T00:00:00') : undefined;
  const rotOf = (t) => (t?.rotation?.on ? rotationState(t, staff, viewD) : null);
  // 일반 배치 + 로테이션으로 이번 주기에 그 사람이 맡은 업무
  const workersOf = (id) => {
    const t = taskById.get(id); const rs = rotOf(t);
    if (t?.personal) return [t.owner];
    return rs ? [rs.worker] : staff.filter(w => (board.assignments[w] || []).includes(id));
  };
  const idsOf = (who) => [
    ...myTasks.filter(p => p.who === who).map(p => p.id),
    ...(board.assignments[who] || []).filter(id => taskById.has(id) && !taskById.get(id).rotation?.on),
    ...board.tasks.filter(t => rotOf(t)?.worker === who).map(t => t.id),
  ];
  // ── 휴가 ──
  // 그 날 휴가인 근무자: 내 휴가는 이 PC의 달력 기록(연장·연차), 다른 사람은 팀으로 공유된 기록을 쓴다.
  const leaveOf = (who, ds) => {
    if (currentMember?.username === who) {
      try { const l = (JSON.parse(localStorage.getItem('em-overtime')) || {})[ds]?.leave; if (l) return l; } catch { /* 기록이 없거나 읽을 수 없으면 무시 */ }
    }
    return leaves.find(r => r.username === who && r.date === ds && r.leave)?.leave || '';
  };
  const LEAVE_TEXT = { annual: '연차', am: '오전반차', pm: '오후반차' };
  // 일별 보기: 연차인 근무자는 업무표에 X로 표시하고, 비주기적(기타) 업무를 뺀 그의 업무를 휴가가 아닌 다른 근무자에게
  // 나눈다(대상 인원이 정해진 로테이션은 그 안에서, 그때그때 업무가 가장 적은 사람에게 순서대로).
  const absent = viewMode === 'day' ? staff.filter(w => leaveOf(w, monDate) === 'annual') : [];
  const subs = {}; // `${업무id}|${대신 맡는 사람}` → 휴가인 사람
  let dayItems = viewMode === 'day' ? boardTasksOn(viewBoard, staff, monDate, !!monHolidays[monDate], dayOpts()) : null;
  if (dayItems && absent.length > 0 && absent.length < staff.length) {
    const present = staff.filter(w => !absent.includes(w));
    const load = Object.fromEntries(present.map(w => [w, 0]));
    dayItems.forEach(i => i.workers.forEach(w => { if (load[w] !== undefined) load[w]++; }));
    dayItems = dayItems.map(i => {
      if (i.kind === '' || !i.workers.some(w => absent.includes(w))) return i; // 기타 업무는 그대로 둔다
      const stay = i.workers.filter(w => !absent.includes(w));
      if (stay.length > 0) return { ...i, workers: stay }; // 이미 다른 담당자가 같이 맡고 있으면 그대로
      const task = taskById.get(i.id);
      // 부(대체 담당)가 지정돼 있고 휴가가 아니면 그 사람이 대신 맡는다(앞에 적은 사람 우선)
      const backup = (task?.backups || []).find(w => present.includes(w) && !i.workers.includes(w));
      if (backup) { load[backup]++; subs[`${i.id}|${backup}`] = i.workers[0]; return { ...i, workers: [backup] }; }
      const poolPresent = task?.rotation?.on ? rotationPool(task, staff).filter(w => present.includes(w)) : [];
      const cands = poolPresent.length ? poolPresent : present;
      const pick = cands.reduce((best, w) => (load[w] < load[best] ? w : best), cands[0]);
      load[pick]++;
      subs[`${i.id}|${pick}`] = i.workers[0];
      return { ...i, workers: [pick] };
    });
  }
  const doneMap = new Map(doneList.map(x => [x.id, x]));
  // 근무자 칸 안의 업무 순서: 기본은 시간순(시간이 없는 업무는 뒤), 수동으로 옮긴 업무는 그 순서가 앞선다.
  const orderIds = (who, list) => {
    const manual = board.order?.[who] || [];
    const mi = (id) => manual.indexOf(id);
    const tk = (id) => { const t = taskById.get(id); return t?.kind ? (t.alarmTime || '99:99') : ''; };
    return list.map((id, i) => ({ id, i })).sort((a, b) => {
      const ma = mi(a.id), mb = mi(b.id);
      if (ma >= 0 && mb >= 0) return ma - mb;
      if (ma >= 0) return -1;
      if (mb >= 0) return 1;
      const ta = tk(a.id), tb = tk(b.id);
      return ta < tb ? -1 : ta > tb ? 1 : a.i - b.i;
    }).map(x => x.id);
  };
  // 같은 근무자 칸 안에서 칩을 다른 칩 자리로 끌어 놓아 순서를 바꾼다(현재 보이는 순서 전체를 수동 순서로 저장)
  function reorderChip(who, dragId, targetId, shown) {
    if (!guard() || dragId === targetId) return;
    const sec = (id) => (taskById.get(id)?.kind ? 'p' : 'o');
    if (sec(dragId) !== sec(targetId)) return; // 주기적↔비주기적 구역 사이는 옮기지 않는다
    const arr = shown.filter(x => x !== dragId);
    arr.splice(arr.indexOf(targetId), 0, dragId);
    commit({ ...board, order: { ...(board.order || {}), [who]: arr } });
  }
  function resetOrder(who) {
    if (!guard()) return;
    const { [who]: _d, ...rest } = board.order || {}; // eslint-disable-line no-unused-vars
    commit({ ...board, order: rest });
  }
  // 업무배분 '완료' 필터용: 고른 날짜에 누군가 완료 표시한 일일·주간·월간 업무. 비주기(기타) 업무는 완료하면 아래 '완료 목록'으로
  // 옮겨지므로 여기(완료 필터)에는 더 이상 나오지 않는다.
  const taskDone = (t) => !!t.kind && doneList.some(x => x.taskId === t.id && x.date === monDate && x.done);
  const emDone = (mkey) => { const who = emAssignAll[mkey]?.who; return !!who && !!doneMap.get(`${monDate}|em:${mkey}|${who}`)?.done; };
  const shownIds = (who) => (dayItems ? dayItems.filter(i => i.workers.includes(who)).map(i => i.id) : idsOf(who));
  const groups = KIND_ORDER.map(k => ({ kind: k, tasks: board.tasks.filter(t => (t.kind || '') === k && (distFilter === 'all' || (distFilter === 'none' ? workersOf(t.id).length === 0 : taskDone(t)))) })).filter(g => g.tasks.length > 0);
  // 로테이션 설정 입력 폼(업무 상세 창 안) — d: 로테이션 초안, set: 일부 값 변경
  function rotationForm(task, d, set) {
    // 새로 켜는 경우 저장할 때와 같이: 지금 배치된 사람이 첫 담당(대상 인원에 있을 때)
    const pv = !task?.rotation?.on ? (() => { const pool = rotationPool({ rotation: d }, staff); const placed = staff.find(w => (taskDlg?.draft.assign || []).includes(w) && pool.includes(w)); return placed ? { ...d, first: placed } : d; })() : d;
    const preview = d.on && staff.length > 0 ? rotationState({ ...task, rotation: pv }, staff, new Date(), 5) : null;
    return (
      <>
              <label className="flex items-center gap-2 text-sm font-medium text-gray-700 mb-3 cursor-pointer select-none">
                <input type="checkbox" checked={!!d.on} onChange={e => set({ on: e.target.checked })} /> 로테이션 사용 (정한 주기마다 담당이 자동으로 넘어갑니다)
              </label>
              {/* 로테이션을 체크했을 때만 세부 설정을 펼친다 */}
              {d.on && (
              <div className="rounded-lg border border-indigo-100 bg-indigo-50/30 px-3 pt-3 pb-1">
                <div className="flex items-center gap-2 mb-3 text-sm">
                  <span className="w-14 text-gray-500 text-xs">주기</span>
                  <input type="number" min="1" max="60" value={d.every} onChange={e => set({ every: e.target.value })} className="w-16 border border-gray-300 rounded px-2 py-1 text-center" />
                  <select value={d.unit} onChange={e => set({ unit: e.target.value })} className="border border-gray-300 rounded px-2 py-1 bg-white">
                    {ROTATION_UNITS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                  <span className="text-gray-500">마다 담당 변경</span>
                </div>
                <div className="flex items-center gap-3 mb-3 text-sm">
                  <span className="w-14 text-gray-500 text-xs">방식</span>
                  {[['sequential', '순차 (직원 순서대로)'], ['random', '무작위 (직전 담당 제외)']].map(([v, l]) => (
                    <label key={v} className="flex items-center gap-1 cursor-pointer select-none">
                      <input type="radio" checked={d.mode === v} onChange={() => set({ mode: v })} /> {l}
                    </label>
                  ))}
                </div>
                <div className="flex items-center gap-2 mb-3 text-sm">
                  <span className="w-14 text-gray-500 text-xs">시작일</span>
                  <input type="date" value={d.start} onChange={e => set({ start: e.target.value })} className="border border-gray-300 rounded px-2 py-1" />
                  <span className="text-[11px] text-gray-400">이 날부터 1주기</span>
                </div>
                <div className="flex items-start gap-2 mb-3 text-sm">
                  <span className="w-14 text-gray-500 text-xs pt-1">대상 인원</span>
                  <div className="flex-1">
                    {(() => {
                      // 순서 = 대상 인원 목록의 순서(비어 있으면 직원 목록 순서 그대로). 칩을 끌어서 앞뒤를 바꾼다.
                      const order = d.pool.length ? d.pool.filter(w => staff.includes(w)) : staff;
                      const rest = staff.filter(w => !order.includes(w));
                      const put = (arr) => set({ pool: arr.length === staff.length && arr.every((x, i) => x === staff[i]) ? [] : arr });
                      const move = (from, to) => {
                        if (!from || from === to || !order.includes(from) || !order.includes(to)) return;
                        const arr = order.filter(x => x !== from);
                        arr.splice(order.indexOf(to), 0, from);
                        put(arr);
                      };
                      return (
                        <>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {order.map((w, i) => (
                              <div key={w} draggable
                                onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', 'rot:' + w); }}
                                onDragOver={e => e.preventDefault()}
                                onDrop={e => { e.preventDefault(); e.stopPropagation(); const t = e.dataTransfer.getData('text/plain'); if (t.startsWith('rot:')) move(t.slice(4), w); }}
                                title="끌어서 순서 변경"
                                className="inline-flex items-center gap-1 pl-1.5 pr-1 py-1 rounded-lg border border-gray-300 bg-white text-sm cursor-grab active:cursor-grabbing select-none shadow-sm">
                                <span className="text-[10px] font-bold text-indigo-500 w-3 text-center">{i + 1}</span>
                                <span className={`w-2.5 h-2.5 rounded-full ${colorOf(w).dot}`} />{w}
                                {order.length > 1 && <button type="button" onClick={() => put(order.filter(x => x !== w))} className="text-gray-300 hover:text-red-500 text-xs leading-none px-0.5" title="이 인원 제외">✕</button>}
                              </div>
                            ))}
                            {rest.map(w => (
                              <button key={w} type="button" onClick={() => put([...order, w])}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-dashed border-gray-300 text-sm text-gray-400 hover:text-gray-700 hover:border-gray-400"
                                title="대상 인원에 추가(맨 뒤)">+ <span className={`w-2.5 h-2.5 rounded-full opacity-50 ${colorOf(w).dot}`} />{w}</button>
                            ))}
                          </div>
                          <p className="text-[11px] text-gray-400 mt-1">{d.mode === 'random' ? '무작위는 순서와 관계없이 이 인원 중에서 뽑습니다.' : '칩을 끌어 다른 칩 자리에 놓으면 순서가 바뀝니다. 1번부터 차례로 돌아갑니다.'}</p>
                        </>
                      );
                    })()}
                  </div>
                </div>
                {preview && (
                  <div className="rounded-lg bg-indigo-50 border border-indigo-100 px-3 py-2 text-xs text-indigo-900 mb-3">
                    <p className="font-semibold mb-1">미리보기 (순서)</p>
                    <p>이번 주기 {preview.startDate.slice(5).replace('-', '/')}~{preview.endDate.slice(5).replace('-', '/')} : <b>{preview.worker}</b></p>
                    {preview.upcoming.map(u => <p key={u.k} className="text-indigo-700">{u.startDate.slice(5).replace('-', '/')}~{u.endDate.slice(5).replace('-', '/')} : {u.worker}</p>)}
                    {d.mode === 'random' && <p className="text-[10px] text-indigo-400 mt-1">무작위 순서는 한 번 정해지면 모든 PC에서 똑같이 유지됩니다.</p>}
                  </div>
                )}
              </div>
              )}
      </>
    );
  }
  // 모든 업무의 월별 일정 표시를 한 번에 끄기/켜기
  function setAllCalendar(on) {
    if (!guard()) return;
    askConfirm(on ? '모든 업무를 월별 모니터링 일정에 표시할까요?' : '모든 업무의 월별 모니터링 일정 표시를 끌까요?\n(업무별로 상세창에서 다시 켤 수 있습니다)', () => {
      commit({ ...board, tasks: board.tasks.map(t => { const { showOnCalendar: _s, ...rest } = t; return on ? rest : { ...rest, showOnCalendar: false }; }) }); // eslint-disable-line no-unused-vars
      flash(on ? '모든 업무를 달력에 표시합니다.' : '모든 업무의 달력 표시를 껐습니다.');
    });
  }
  const calOnCount = board.tasks.filter(t => t.showOnCalendar !== false).length;

  // ── 일별 보기 ──
  // 위쪽 날짜 막대에서 고른 날짜(monDate)가 화면 전체의 기준이다. '일별' 보기에서는 근무자 칸에 그 날 해야 하는 업무만
  // (매일·주간·월간 주기와 마감기한, 로테이션은 그 날짜의 담당 기준) 나오고, '전체' 보기에서는 배치된 업무가 모두 나온다.
  const emItemsOf = (ds) => {
    return [
      ...(monByDate[ds] || []).flatMap(({ zone, measurement }) => monitoringButtons(zone).map(b => ({ ...b, mkey: `${zone.id}:${measurement.num}:${b.key}`, tip: `${zone.category} · ${zone.grade || ''} ${measurement.num}/${totalCount(zone)}회차` }))),
      ...(monTempByDate[ds] || []).flatMap(t => monitoringButtons(t, { suffix: '[임시]' }).map(b => ({ ...b, mkey: `t${t.id}:${b.key}`, tip: '임시일정' }))),
    ];
  };
  // 환경모니터링 건수는 달력의 '측정일정(N건)'과 같게 구역 일정 수로 센다(측정 종류별 버튼 수가 아니라)
  const emCount = (ds) => (monByDate[ds] || []).length;
  // EM 배치 전체(일정에 연동): 새 방식(emAssign) + 예전 날짜 기준(monAssign) 배치를 같은 구역의 가장 가까운(±10일) 일정에 연결
  const emAssignAll = (() => {
    const out = { ...(board.emAssign || {}) };
    const used = new Set(Object.keys(out));
    const shiftDay = (ds, n) => { const d = new Date(ds + 'T00:00:00'); d.setDate(d.getDate() + n); return fmtDate(d); };
    const tempIds = new Set(mon.temps.map(t => `t${t.id}`));
    for (const [date, items] of Object.entries(board.monAssign || {})) {
      for (const [oldKey, v] of Object.entries(items || {})) {
        const [zid, ...rest] = oldKey.split(':');
        if (tempIds.has(zid)) { if (!(oldKey in out)) out[oldKey] = v; continue; } // 임시일정은 아이디 기준이라 그대로
        const key = rest.join(':');
        let best = null;
        for (let off = 0; off <= 10 && !best; off++) {
          for (const sg of (off === 0 ? [0] : [-1, 1])) {
            const ev = (monByDate[shiftDay(date, sg * off)] || []).find(e => String(e.zone.id) === zid && !used.has(`${e.zone.id}:${e.measurement.num}:${key}`));
            if (ev) { best = `${ev.zone.id}:${ev.measurement.num}:${key}`; break; }
          }
        }
        if (best) { out[best] = v; used.add(best); }
      }
    }
    return out;
  })();
  const emMap = Object.fromEntries(emItemsOf(monDate).map(b => [b.mkey, b])); // 근무자 칸의 EM 칩을 같은 색으로 그리기 위함
  const dayCount = (ds) => boardTasksOn(viewBoard, staff, ds, !!monHolidays[ds], dayOpts()).length + emCount(ds);

  function dayBar() {
    const weekStartMon = (() => { try { return localStorage.getItem('em-week-start') === 'mon'; } catch { return false; } })();
    const base = new Date(monDate + 'T00:00:00');
    const startOff = weekStartMon ? (base.getDay() + 6) % 7 : base.getDay();
    const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(base); d.setDate(base.getDate() - startOff + i); return d; });
    const shift = (n) => { const d = new Date(base); d.setDate(d.getDate() + n); setMonDate(fmtDate(d)); };
    const hol = monHolidays[monDate];
    return (
      <div className="rounded-xl border border-gray-200 bg-white px-4 py-3 mb-4">
        {/* 제목: ○○년 ○월 ○일 일일업무 — 양 끝 화살표로 하루씩 이동 */}
        <div className="flex items-center justify-between gap-3 mb-3">
          <button type="button" onClick={() => shift(-1)} title="전날" className="w-9 h-9 shrink-0 flex items-center justify-center rounded-full border border-gray-300 bg-white text-xl leading-none text-gray-600 hover:bg-gray-50">‹</button>
          <h2 className="flex-1 text-center text-xl font-bold text-gray-800">
            {base.getFullYear()}년 {base.getMonth() + 1}월 {base.getDate()}일 일일업무
            <span className={`ml-2 text-sm font-semibold ${base.getDay() === 0 || hol ? 'text-red-500' : base.getDay() === 6 ? 'text-blue-500' : 'text-gray-400'}`}>({DOW[base.getDay()]}요일){hol ? ` · ${hol}` : ''}</span>
          </h2>
          <button type="button" onClick={() => shift(1)} title="다음날" className="w-9 h-9 shrink-0 flex items-center justify-center rounded-full border border-gray-300 bg-white text-xl leading-none text-gray-600 hover:bg-gray-50">›</button>
        </div>
        <div className="flex items-center justify-center gap-2 mb-2.5 flex-wrap">
          <div className="inline-flex rounded-lg overflow-hidden border border-gray-300 text-xs font-medium">
            <button type="button" onClick={() => setViewMode('day')} className={`px-3 py-1 ${viewMode === 'day' ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`} title="고른 날짜에 해야 하는 업무만 보기">일별 보기</button>
            <button type="button" onClick={() => setViewMode('all')} className={`px-3 py-1 border-l border-gray-300 ${viewMode === 'all' ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`} title="배치된 업무를 날짜와 관계없이 모두 보기">전체 보기</button>
          </div>
          <span className="text-[11px] text-gray-400">{viewMode === 'day' ? '개인별 업무표에 이 날 해당하는 업무만 나옵니다' : '배치된 업무를 모두 보여줍니다 (날짜는 환경모니터링 일정용)'}</span>
          <button type="button" onClick={() => setMonDate(todayStr())} className="px-2 py-0.5 text-xs rounded border border-gray-300 bg-white text-gray-600 hover:bg-gray-50">오늘</button>
          <input type="date" value={monDate} onChange={e => e.target.value && setMonDate(e.target.value)} className="text-xs rounded border border-gray-300 px-1.5 py-0.5 text-gray-600" />
        </div>
        <div className="grid grid-cols-7 gap-1">
          {days.map(d => {
            const ds = fmtDate(d); const sel = ds === monDate; const n = dayCount(ds); const isToday = ds === todayStr(); const off = d.getDay() === 0 || !!monHolidays[ds];
            return (
              <button key={ds} type="button" onClick={() => setMonDate(ds)} title={monHolidays[ds] || ''}
                className={`flex flex-col items-center py-1 rounded-lg border text-xs transition-colors ${sel ? 'bg-blue-600 border-blue-600 text-white' : 'bg-white border-gray-200 hover:bg-blue-50'}`}>
                <span className={`font-semibold ${sel ? '' : off ? 'text-red-500' : d.getDay() === 6 ? 'text-blue-500' : 'text-gray-600'}`}>{DOW[d.getDay()]}</span>
                <span className={`text-[11px] ${sel ? 'text-white/90' : isToday ? 'text-blue-600 font-bold' : 'text-gray-400'}`}>{d.getMonth() + 1}/{d.getDate()}</span>
                <span className={`mt-0.5 text-[10px] leading-none px-1 py-0.5 rounded-full ${n ? (sel ? 'bg-white/25 text-white' : 'bg-blue-100 text-blue-700') : 'opacity-0'}`} title="이 날 업무+모니터링 일정 건수">{n || 0}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  // [환경모니터링(EM)] 구역 — 고른 날짜의 모니터링 일정이 측정 종류별 버튼으로 나온다. 버튼은 근무자 칸으로 끌어다 배치할 수 있다.
  function monitoringBox() {
    const assigned = emAssignAll;
    const items = emItemsOf(monDate).filter(b => distFilter === 'all' || (distFilter === 'none' ? !assigned[b.mkey] : emDone(b.mkey)));
    return (
      <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 px-3 py-2.5 mb-3">
        <p className="text-xs font-bold text-emerald-700 mb-2">🌿 환경모니터링 <span className="px-1 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-bold align-middle">EM</span>
          <span className="font-normal text-gray-400"> — 측정일정 {emCount(monDate)}건{adminUnlocked ? ' · 끌어서 근무자에게 배치' : ''}</span></p>
        {items.length === 0 ? (
          <p className="text-xs text-gray-300 py-1">{distFilter !== 'all' && emCount(monDate) > 0 ? (distFilter === 'none' ? '미분배 모니터링 일정이 없습니다.' : '완료된 모니터링 일정이 없습니다.') : '이 날은 모니터링 일정이 없습니다.'}</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {items.map(b => {
              const who = assigned[b.mkey]?.who;
              return (
                <span key={b.mkey} title={b.tip + (who ? ` · 배치: ${who}` : '')}
                  draggable={adminUnlocked}
                  onDragStart={e => startDrag(e, { kind: 'mon', date: monDate, mkey: b.mkey, label: b.label, tip: b.tip })}
                  className={`inline-flex items-center gap-1.5 pl-1.5 pr-2.5 py-1 rounded-lg border text-sm font-medium shadow-sm select-none ${who ? 'bg-green-100 border-green-400 text-green-900' : 'bg-white border-gray-300 text-gray-800'} ${adminUnlocked ? 'cursor-grab active:cursor-grabbing' : ''}`}>
                  <span className="text-[10px] leading-none font-bold px-1.5 py-1 rounded border bg-white/70 border-emerald-300 text-emerald-700">EM</span>
                  <EmLabel b={b} />
                  {who && <span className={`w-2.5 h-2.5 rounded-full ${colorOf(who).dot}`} />}
                </span>
              );
            })}
          </div>
        )}
      </div>
    );
  }
  const canImport = dutyTasksOf(duty).some(t => !taskById.has(t.id));

  return (
    <div className="p-6 max-w-[1600px] mx-auto">
      <div className="flex items-center gap-3 mb-1 flex-wrap">
        <h1 className="text-2xl font-bold text-gray-800">👥 개인별 업무표</h1>
        {adminUnlocked && <button type="button" onClick={() => setStaffDlg({ input: '' })} className="text-xs px-2.5 py-1 rounded-lg border border-gray-300 bg-white text-gray-600 hover:bg-gray-50" title="근무자(직원) 추가·삭제">👥 직원 관리</button>}
        {!adminUnlocked && <span className="text-xs text-gray-400">🔒 보기 전용 — 관리자로 로그인하면 업무를 배치할 수 있습니다</span>}
        {notice && <span className={`text-xs font-medium ${notice.isError ? 'text-red-500' : 'text-green-600'}`}>{notice.text}</span>}
      </div>
      <div className="mb-3" />

      {/* 날짜 막대 — 화면 전체(근무자 칸·환경모니터링)의 기준 날짜와 일별/전체 보기 */}
      {dayBar()}

      {/* 예정업무 — 모든 날짜에 공통으로 보이는 항목들(관리자만 추가·수정·삭제), 일별 표시(날짜 막대)와 개인별 업무표 사이 */}
      {(() => {
        // 예정일이 빠른 순(예정일 없는 항목은 뒤), 같으면 등록 순
        const items = [...notes].filter(x => !x.date).sort((p, q) => String(p.due || '9999').localeCompare(String(q.due || '9999')) || String(p.createdAt || p.updatedAt || '').localeCompare(String(q.createdAt || q.updatedAt || '')));
        if (!adminUnlocked && items.length === 0) return null; // 관리자가 아니면 항목이 있을 때만 보인다
        return (
          <div className="rounded-xl border border-purple-200 bg-purple-50/60 px-4 py-3 mb-4">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-purple-800">📝 예정업무</span>
              {adminUnlocked && <button type="button" onClick={() => setNoteDlg({ id: null, text: '', due: '' })} className="px-2.5 py-1 text-xs font-medium text-white bg-purple-600 rounded-lg hover:bg-purple-700">+ 예정업무 추가</button>}
              {adminUnlocked && <span className="text-[11px] text-purple-400">눌러서 수정</span>}
            </div>
            {items.length === 0 ? (
              <p className="text-xs text-purple-300 mt-2">등록된 예정업무가 없습니다.</p>
            ) : (
              <div className="flex flex-wrap gap-2 mt-2.5">
                {items.map(n => (
                  <div key={n.id} onClick={() => adminUnlocked && setNoteDlg({ id: n.id, text: n.text, due: n.due || '' })}
                    title={n.due ? `예정일 ${n.due}` : '예정일 없음'}
                    className={`inline-flex items-start gap-1.5 pl-3 pr-1.5 py-1.5 rounded-lg border border-purple-300 bg-purple-100 text-sm font-medium text-purple-900 shadow-sm max-w-full ${adminUnlocked ? 'cursor-pointer hover:bg-purple-200' : ''}`}>
                    {n.due && (() => { const dl = dueLabel(n.due, 'todo'); return (
                      <span className="shrink-0 inline-flex items-center gap-1 mt-0.5">
                        <span className="text-[11px] font-semibold text-purple-600 tabular-nums">{n.due.slice(5, 7)}/{n.due.slice(8, 10)}</span>
                        <span className={`text-[11px] leading-none font-bold px-1.5 py-1 rounded border ${dl.cls}`}>{dl.text}</span>
                      </span>
                    ); })()}
                    <span className="whitespace-pre-line break-words min-w-0">{n.text}</span>
                    {adminUnlocked && <button type="button" onClick={e => { e.stopPropagation(); removeNoteItem(n.id); }} className="text-purple-400 hover:text-red-500 text-xs leading-none px-0.5 mt-0.5" title="삭제">✕</button>}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })()}

      {/* 개인별 업무표 */}
      {/* 근무자 칸 — 인원수만큼 가로로, 사람마다 다른 색 */}
      {staff.length === 0 ? (
        <p className="text-sm text-gray-400 py-8 text-center">직원이 없습니다. 위의 '직원 관리'에서 근무자를 먼저 추가하세요.</p>
      ) : (
        <div className="overflow-x-auto pb-2">
          {/* 근무자 칸은 위→아래로 [이름 / 환경모니터링 / 주기적 / 비주기적 / 담당 업무] 5개 행을 같이 쓴다 → 모든 근무자의 같은 구역 제목이 한 줄에 맞춰진다 */}
          <div className="grid gap-x-4" style={{ gridTemplateColumns: `repeat(${staff.length}, minmax(240px, 1fr))`, gridTemplateRows: 'auto auto auto auto minmax(60px, 1fr)' }}>
            {staff.map(who => {
              const c = colorOf(who);
              const ids = orderIds(who, shownIds(who));
              // 지금 모니터링 일정에 실제로 있는 항목만(일정이 바뀌어 없어진 배치는 보이지 않고, 옮겨진 일정은 따라온다)
              const emIds = emItemsOf(monDate).filter(b => emAssignAll[b.mkey]?.who === who).map(b => [b.mkey, { label: b.label, tip: b.tip }]);
              // 완료 표시: 매일·주간·월간은 고른 날짜 기준, 기타는 날짜와 관계없이, EM은 그 날짜 기준
              // 적격성평가·청구서는 마지막 진행 단계까지 가면 끝난 것으로 본다
              const stageFinalOf = (t) => !!(t && CAT_STAGES[t.cat]) && stageOf(t.id, who, t.cat) === CAT_STAGES[t.cat][CAT_STAGES[t.cat].length - 1];
              const isDoneTask = (tid) => { const t = taskById.get(tid); const e = doneMap.get(`${t?.kind ? monDate : '*'}|${tid}|${who}`); return e ? e.done : (!t?.kind && (stageFinalOf(t) || prOf(t, who, rotOf(t)).status === 'done')); };
              const doneCnt = ids.filter(isDoneTask).length + emIds.filter(([mk]) => doneMap.get(`${monDate}|em:${mk}|${who}`)?.done).length;
              const totalCnt = ids.length + emIds.length;
              // 비주기(기타) 업무는 완료하면 표에서 없애고(아래 '완료 목록'에 날짜와 함께 남는다), 일일·주간·월간·환경모니터링은
              // 지우지 않고 그 자리에 빗금(취소선) 처리만 한다.
              // (진행 단계가 있는 업무는 마지막 단계여도 칸에 남겨 단계를 되돌릴 수 있게 하고, 관리자가 완료 처리했을 때만 목록으로 옮긴다)
              const visIds = ids.filter(id => { const t = taskById.get(id); if (t?.kind) return true; if (t && CAT_STAGES[t.cat]) return !doneMap.get(`*|${id}|${who}`)?.done; return !isDoneTask(id); });
              const visEm = emIds;
              const over = overCol === who;
              // 기한 경고 — 아직 끝나지 않은 비주기 업무와 담당 업무(업무별 진행상황)의 기한을 센다
              //   기한 지남(D+) · 하루 전부터(D-1·D-DAY) 빨강 · 일주일 전부터(D-7~D-2) 주황
              const dueItems = [
                ...visIds.map(id => taskById.get(id)).filter(t => t && !t.kind && !isDoneTask(t.id)).map(t => ({ name: t.name, due: prOf(t, who, rotOf(t)).due })),
                ...ups.filter(u => upAssignees(u).includes(who) && upStageOf(u) !== '완료').map(u => ({ name: u.title || '(제목 없음)', due: u.due_date })),
              ].filter(x => x.due).map(x => ({ ...x, left: daysLeft(x.due) }));
              const overdueList = dueItems.filter(x => x.left < 0);
              const soonList = dueItems.filter(x => x.left >= 0 && x.left <= 7).sort((a, b) => a.left - b.left);
              const soonRed = soonList.some(x => x.left <= 1);
              const lv = viewMode === 'day' ? leaveOf(who, monDate) : '';
              const away = lv === 'annual';
              return (
                <div key={who}
                  onDragOver={e => { if (adminUnlocked) { e.preventDefault(); setOverCol(who); } }}
                  onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOverCol(null); }}
                  onDrop={e => dropOnStaff(e, who)}
                  style={{ gridRow: 'span 5', gridTemplateRows: 'subgrid' }}
                  className={`relative rounded-xl border-2 grid mb-4 transition-colors ${over ? c.over : c.col}`}>
                  {/* 연차인 근무자: 칸 전체에 큰 X */}
                  {away && (
                    <svg className="pointer-events-none absolute inset-0 w-full h-full z-10" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                      <line x1="0" y1="0" x2="100" y2="100" stroke="#fca5a5" strokeOpacity="0.7" strokeWidth="5" vectorEffect="non-scaling-stroke" />
                      <line x1="100" y1="0" x2="0" y2="100" stroke="#fca5a5" strokeOpacity="0.7" strokeWidth="5" vectorEffect="non-scaling-stroke" />
                    </svg>
                  )}
                  <div className={`px-3 py-2.5 rounded-t-[10px] flex items-center justify-between ${c.head}`}>
                    <span className="font-semibold">👤 {who}{lv && <span className="ml-2 text-[11px] px-1.5 py-0.5 rounded bg-white/90 text-red-600 font-bold align-middle" title="이 날 휴가 — 달력의 연차·반차 기록 기준">{away ? '✕ ' : ''}{LEAVE_TEXT[lv]}</span>}</span>
                    <span className="flex items-center gap-1.5">
                      {overdueList.length > 0 && (
                        <span className="text-[11px] font-bold px-1.5 py-0.5 rounded bg-red-600 text-white border border-white/70"
                          title={`기한이 지난 일정\n${overdueList.map(x => `· ${x.name} (D+${-x.left})`).join('\n')}`}>⚠ 기한 지남 {overdueList.length}건</span>
                      )}
                      {soonList.length > 0 && (
                        <span className={`text-[11px] font-bold px-1.5 py-0.5 rounded border ${soonRed ? 'bg-red-50 text-red-600 border-red-300' : 'bg-orange-100 text-orange-700 border-orange-300'}`}
                          title={`기한이 다가오는 일정(빨강: 하루 전부터, 주황: 일주일 전부터)\n${soonList.map(x => `· ${x.name} (${x.left === 0 ? 'D-DAY' : `D-${x.left}`})`).join('\n')}`}>⏰ 임박 {soonList.length}건</span>
                      )}
                      <span className="text-xs opacity-90">{totalCnt === 0 ? '0건' : `${doneCnt}/${totalCnt} 완료`}</span>
                    </span>
                  </div>
                  <div className="px-2.5 pt-2.5">
                      <div className="rounded-lg border border-emerald-300 bg-emerald-50/70 p-1.5 space-y-1.5">
                        <p className="text-[11px] font-bold px-1 text-emerald-700">🌿 환경모니터링</p>
                        {visEm.map(([mkey, v]) => (
                          <div key={mkey} draggable={adminUnlocked} title={`${v.tip || ''}${v.tip ? ' · ' : ''}더블클릭: 완료 표시`}
                            onDragStart={e => startDrag(e, { kind: 'mon-placed', date: monDate, mkey, label: v.label, tip: v.tip })}
                            onDoubleClick={() => toggleDone(who, monDate, `em:${mkey}`, !!doneMap.get(`${monDate}|em:${mkey}|${who}`)?.done, { name: v.label, kind: 'EM' })}
                            style={doneMap.get(`${monDate}|em:${mkey}|${who}`)?.done ? HATCH : undefined}
                            className={`rounded-lg border px-2.5 py-1.5 shadow-sm flex items-center gap-1.5 select-none ${doneMap.get(`${monDate}|em:${mkey}|${who}`)?.done ? 'bg-green-200 border-green-500' : c.chip} ${adminUnlocked ? 'cursor-grab active:cursor-grabbing' : ''}`}>
                            <span className="shrink-0 text-[10px] leading-none font-bold px-1.5 py-1 rounded border bg-emerald-100 border-emerald-300 text-emerald-700">EM</span>
                            <span className={`flex-1 text-sm font-medium break-words flex flex-wrap items-center gap-1 ${doneMap.get(`${monDate}|em:${mkey}|${who}`)?.done ? 'line-through opacity-70' : ''}`}><EmLabel b={emMap[mkey] || { name: v.label, segs: [] }} /></span>
                            {doneMap.get(`${monDate}|em:${mkey}|${who}`)?.done && <span className="shrink-0 text-[10px] leading-none font-bold px-1.5 py-1 rounded bg-green-600 text-white">✓ 완료</span>}
                          </div>
                        ))}
                        {visEm.length === 0 && <p className="text-[11px] text-gray-300 px-1 py-1">{emIds.length > 0 ? '모두 완료 ✓' : '없음'}</p>}
                      </div>
                  </div>
                    {[
                      { key: 'p', title: '🔁 주기적 업무', box: 'border-black/10 bg-white/50', head: 'text-sky-700', list: visIds.filter(id => taskById.get(id)?.kind), all: ids.filter(id => taskById.get(id)?.kind) },
                      { key: 'o', title: '📌 비주기적 업무', box: 'border-dashed border-black/20 bg-white/30', head: 'text-gray-600', list: visIds.filter(id => !taskById.get(id)?.kind), all: ids.filter(id => !taskById.get(id)?.kind) },
                    ].map(sec => (
                    <div key={sec.key} className="px-2.5 pt-2 pb-0.5">
                    <div className={`relative overflow-hidden rounded-lg border p-1.5 space-y-2 h-full ${sec.box}`}>
                      <p className={`text-[11px] font-bold px-1 flex items-center ${sec.head}`}>{sec.title}
                        {sec.key === 'p' && adminUnlocked && (board.order?.[who] || []).length > 0 && (
                          <button type="button" onClick={() => resetOrder(who)} className="ml-auto text-[10px] font-medium text-gray-400 hover:text-blue-600" title="수동으로 바꾼 순서를 지우고 시간순으로 되돌립니다">↺ 시간순</button>
                        )}
                      </p>
                    {sec.list.map(id => {
                      const t = taskById.get(id);
                      const rs = rotOf(t);
                      const track = !t.kind; // 기타 업무만 기한·완료표시
                      const pr = track ? prOf(t, who, rs) : { due: '', status: 'todo' };
                      const doneEntry = doneMap.get(`${t.kind ? monDate : '*'}|${id}|${who}`);
                      const hasStages = !!CAT_STAGES[t.cat] && !t.kind;
                      const stage = hasStages ? stageOf(id, who, t.cat) : '';
                      const canStage = adminUnlocked || currentMember?.username === who;
                      const done = doneEntry ? doneEntry.done : (hasStages ? stageFinalOf(t) : (track && pr.status === 'done'));
                      const effStatus = track ? (done ? 'done' : pr.status === 'done' ? 'todo' : pr.status) : 'todo';
                      const dl = track ? dueLabel(pr.due, effStatus) : null;
                      const overdue = !!(dl?.overdue && !done); // 비주기 업무의 기한(D-day)이 지났는데 아직 완료되지 않음
                      return (
                        <div key={id}
                          draggable={adminUnlocked}
                          onDragStart={e => startDrag(e, t.personal ? { kind: 'my', taskId: id, from: who } : { kind: 'placed', taskId: id, from: who })}
                          onDragOver={e => { if (adminUnlocked) e.preventDefault(); }}
                          onDrop={e => {
                            const d = readDrag(e);
                            if (d?.kind === 'placed' && d.from === who && d.taskId !== id) { e.preventDefault(); e.stopPropagation(); setOverCol(null); reorderChip(who, d.taskId, id, ids); }
                          }}
                          onClick={() => chipClick(() => (t.personal ? openMy(t) : openTask(t)))}
                          onDoubleClick={() => chipDouble(() => toggleDone(who, t.kind ? monDate : '*', id, done, { name: t.name, kind: t.kind || '' }))}
                          onMouseEnter={e => showTip(e, t, who)} onMouseLeave={() => setTip(null)}
                          style={done ? HATCH : overdue ? { borderColor: '#dc2626', boxShadow: '0 0 0 2px rgba(220,38,38,.45)', backgroundColor: '#fef2f2' } : undefined}
                          className={`rounded-lg border px-2.5 py-2 shadow-sm cursor-pointer select-none ${done ? 'bg-green-200 border-green-500 text-green-900' : c.chip} ${adminUnlocked ? 'active:cursor-grabbing' : ''}`}>
                          <div className="flex items-center gap-1.5">
                            <span className={`shrink-0 text-[10px] leading-none font-bold px-1.5 py-1 rounded border ${badgeCls(t)}`}>{badgeShort(t)}</span>
                            <span className={`min-w-0 text-sm font-medium break-words ${done ? 'line-through opacity-70' : ''}`}>{t.name}</span>
                            {hasStages && testDateOf(id, who) && (
                              <button type="button" disabled={!canStage} title={canStage ? '시험 예정일 — 누르면 날짜를 바꿉니다' : '시험 예정일'}
                                onMouseDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); if (canStage) setTestDlg({ who, taskId: id, name: t.name, date: testDateOf(id, who) }); }} onDoubleClick={e => e.stopPropagation()}
                                className={`shrink-0 text-xs font-bold text-red-600 tabular-nums ${canStage ? 'hover:underline' : 'cursor-default'}`}>{testMd(testDateOf(id, who))}</button>
                            )}
                            {hasStages && stage === TEST_STAGE && !testDateOf(id, who) && canStage && (
                              <button type="button" onMouseDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); setTestDlg({ who, taskId: id, name: t.name, date: '' }); }} onDoubleClick={e => e.stopPropagation()}
                                className="shrink-0 text-[11px] font-semibold text-red-500 hover:underline">예정일 입력</button>
                            )}
                            {subs[`${id}|${who}`] && <span className="shrink-0 text-[10px] leading-none font-bold px-1.5 py-1 rounded border bg-red-50 border-red-200 text-red-600" title={`${subs[`${id}|${who}`]}님(정)이 휴가라 대신 맡음${(taskById.get(id)?.backups || []).includes(who) ? ' — 부 담당' : ''}`}>{(taskById.get(id)?.backups || []).includes(who) ? '부' : '대신'}</span>}
                            <span className="flex-1" />
                            {done && <span className="shrink-0 text-[10px] leading-none font-bold px-1.5 py-1 rounded bg-green-600 text-white">✓ 완료</span>}
                            {rs && <span className="text-indigo-500 text-xs leading-none">🔄</span>}
                            {!track && t.alarmTime && <span className="shrink-0 ml-auto text-xs font-bold tabular-nums text-gray-600 bg-white/70 border border-black/10 rounded px-1.5 py-0.5" title="시간">{t.alarmTime}</span>}
                            {track && dl && <span className={`shrink-0 text-[11px] leading-none font-bold px-1.5 py-1 rounded border ${dl.cls}`} title={overdue ? `마감 ${pr.due} — 기한이 지났습니다` : `마감 ${pr.due}`}>{overdue ? `⚠ ${dl.text}` : dl.text}</span>}
                            {hasStages ? (
                              <select value={stage} disabled={!canStage} onChange={e => changeStage(who, id, e.target.value)}
                                onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} draggable={false}
                                title={canStage ? '진행 단계를 고르세요' : '본인의 업무만 바꿀 수 있습니다'}
                                className={`shrink-0 text-[11px] font-semibold rounded border px-1 py-0.5 ${canStage ? 'cursor-pointer' : 'cursor-default'} ${stFinalCls(stage, t.cat)}`}>
                                {CAT_STAGES[t.cat].map(st => <option key={st} value={st} className="bg-white text-gray-800">{st}</option>)}
                              </select>
                            ) : track && !t.personal && (adminUnlocked ? (
                              <select value={effStatus} onChange={e => setProgress(who, id, { status: e.target.value })}
                                onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} draggable={false}
                                className={`shrink-0 text-[11px] font-semibold rounded border px-1 py-0.5 cursor-pointer ${STATUS_CLS[effStatus]}`}>
                                {STATUS.map(([v, l]) => <option key={v} value={v} className="bg-white text-gray-800">{l}</option>)}
                              </select>
                            ) : (
                              <span className={`shrink-0 text-[11px] font-semibold rounded border px-1.5 py-0.5 ${STATUS_CLS[effStatus]}`}>{STATUS.find(s => s[0] === effStatus)?.[1]}</span>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                    {sec.list.length === 0 && <p className="text-[11px] text-gray-300 px-1 py-1">{away && sec.key === 'p' ? '휴가 · 업무 분배됨' : sec.all.length > 0 ? '모두 완료 ✓' : viewMode === 'day' ? '이 날 해당 없음' : '없음'}</p>}
                    {sec.key === 'o' && (adminUnlocked || currentMember?.username === who) && (
                      <button type="button" onClick={() => openMy(null, who)}
                        className="w-full py-1.5 text-xs font-medium text-gray-500 border border-dashed border-gray-300 rounded-lg hover:bg-white hover:text-blue-600 hover:border-blue-300">+ 업무추가</button>
                    )}
                    </div>
                    </div>
                    ))}
                    {/* 담당 업무 — 업무별 진행상황에서 이 사람이 담당자로 지정된 건(완료 전까지), 완료기한 D-day와 진행 단계 */}
                    {(() => {
                      // 업무별 진행상황의 단계(미완료·진행중·완료) — 예전 단계 이름은 새 단계로 읽는다
                      const stageOfUp = upStageOf;
                      const assignees = upAssignees;
                      const UP_CLS = { '미완료': 'bg-gray-100 text-gray-600', '진행중': 'bg-blue-100 text-blue-700' };
                      const mine = ups.filter(u => assignees(u).includes(who) && stageOfUp(u) !== '완료')
                        .sort((p, q) => String(p.due_date || '9999').localeCompare(String(q.due_date || '9999')) || String(p.title || '').localeCompare(String(q.title || '')));
                      return (
                        <div className="px-2.5 pt-2 pb-2.5">
                          <div className="rounded-lg border border-indigo-200 bg-indigo-50/40 p-1.5 space-y-1.5 h-full">
                            <p className="text-[11px] font-bold px-1 text-indigo-700 flex items-center">📍 담당 업무 <span className="ml-1 font-normal text-gray-400">업무별 진행상황</span>{mine.length > 0 && <span className="ml-auto font-semibold">{mine.length}건</span>}</p>
                            {mine.map(u => { const dl = u.due_date ? dueLabel(u.due_date, 'todo') : null; return (
                              <div key={u.id} onClick={() => onOpenPage?.('usagepoints')} title={adminUnlocked ? '누르면 업무별 진행상황으로 이동 · 끌어서 다른 근무자 칸에 놓으면 담당자가 바뀝니다' : '누르면 업무별 진행상황으로 이동합니다'}
                                draggable={adminUnlocked} onDragStart={e => startDrag(e, { kind: 'up', upId: u.id, from: who })}
                                className={`rounded-lg border border-indigo-200 bg-white px-2.5 py-1.5 flex items-center gap-1.5 cursor-pointer hover:bg-indigo-50 select-none ${adminUnlocked ? 'active:cursor-grabbing' : ''}`}>
                                <span className={`shrink-0 text-[10px] leading-none font-bold px-1.5 py-1 rounded-full ${UP_CLS[stageOfUp(u)] || UP_CLS['미완료']}`}>{stageOfUp(u)}</span>
                                <span className="min-w-0 flex-1 text-sm font-medium text-gray-800 break-words">{u.title || '(제목 없음)'}</span>
                                {dl && <span className={`shrink-0 text-[11px] leading-none font-bold px-1.5 py-1 rounded border ${dl.cls}`} title={`완료기한 ${u.due_date}`}>{dl.text}</span>}
                              </div>
                            ); })}
                            {mine.length === 0 && <p className="text-[11px] text-gray-300 px-1 py-1">담당 업무 없음</p>}
                            {(adminUnlocked || currentMember?.username === who) && (
                              <button type="button" onClick={() => onAddUsageTask?.(who)} title="업무별 진행상황의 추가 창이 열리고, 담당자가 이 사람으로 지정됩니다"
                                className="w-full py-1.5 text-xs font-medium text-gray-500 border border-dashed border-indigo-300 rounded-lg hover:bg-white hover:text-indigo-600 hover:border-indigo-400">+ 업무추가</button>
                            )}
                          </div>
                        </div>
                      );
                    })()}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 업무배분 — 업무 버튼·환경모니터링 일정 (개인별 업무표 아래) */}
      <div
        onDragOver={e => { if (adminUnlocked) { e.preventDefault(); setOverPalette(true); } }}
        onDragLeave={() => setOverPalette(false)}
        onDrop={dropOnPalette}
        className={`rounded-xl border bg-white p-4 mt-5 mb-5 transition-colors ${overPalette ? 'border-red-300 bg-red-50/40' : 'border-gray-200'}`}
      >
        <div className="flex items-center gap-2 mb-3 flex-wrap">
          <span className="text-sm font-semibold text-gray-700">📋 업무배분</span>
          {/* 필터: 전체보기 / 미분배(아직 근무자에게 배치되지 않은 업무·모니터링 일정) */}
          {(() => {
            const asg = emAssignAll;
            const undist = board.tasks.filter(t => workersOf(t.id).length === 0).length + emItemsOf(monDate).filter(b => !asg[b.mkey]).length;
            const total = board.tasks.length + emItemsOf(monDate).length;
            const doneN = board.tasks.filter(taskDone).length + emItemsOf(monDate).filter(b => emDone(b.mkey)).length;
            return (
              <div className="inline-flex rounded-lg overflow-hidden border border-gray-300 text-xs font-medium">
                <button type="button" onClick={() => setDistFilter('all')} className={`px-3 py-1.5 ${distFilter === 'all' ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`} title="모든 업무 보기">전체보기 ({total})</button>
                <button type="button" onClick={() => setDistFilter('none')} className={`px-3 py-1.5 border-l border-gray-300 ${distFilter === 'none' ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`} title="아직 근무자에게 배치되지 않은 업무만 보기">미분배 ({undist})</button>
                <button type="button" onClick={() => setDistFilter('done')} className={`px-3 py-1.5 border-l border-gray-300 ${distFilter === 'done' ? 'bg-green-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`} title="완료 표시한 업무만 보기 (매일·주간·월간·환경모니터링은 위에서 고른 날짜 기준)">완료 ({doneN})</button>
              </div>
            );
          })()}
          {adminUnlocked && (
            <>
              <button onClick={() => openTask(null)}
                className="px-3 py-1.5 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700">+ 업무 추가</button>
              {canImport && (
                <button onClick={importFromDuty} className="px-3 py-1.5 border border-gray-300 text-gray-600 rounded-lg text-sm hover:bg-gray-50"
                  title="주간근무의 매일·주간·월간 업무 중 아직 가져오지 않은 것을 업무 버튼으로 추가합니다">📥 주간근무 업무 가져오기</button>
              )}
              {board.tasks.length > 0 && (
                calOnCount > 0
                  ? <button onClick={() => setAllCalendar(false)} className="px-3 py-1.5 border border-gray-300 text-gray-600 rounded-lg text-sm hover:bg-gray-50"
                      title="모든 업무의 '월별 모니터링 일정에 표시'를 한 번에 끕니다">📆 달력 표시 모두 끄기 ({calOnCount})</button>
                  : <button onClick={() => setAllCalendar(true)} className="px-3 py-1.5 border border-gray-300 text-gray-600 rounded-lg text-sm hover:bg-gray-50"
                      title="모든 업무를 월별 모니터링 일정에 표시합니다">📆 달력 표시 모두 켜기</button>
              )}
              <span className="text-[11px] text-gray-400">버튼을 끌어서 근무자 칸에 놓으세요 · 배치된 칩을 이 영역에 놓거나 상세창의 배치 체크를 풀면 해제됩니다</span>
            </>
          )}
        </div>
        {monitoringBox()}
        {board.tasks.length > 0 && groups.length === 0 ? (
          <p className="text-sm text-gray-300 py-2">{distFilter === 'done' ? '완료된 업무가 없습니다. (매일·주간·월간은 고른 날짜 기준)' : '미분배 업무가 없습니다. 모든 업무가 근무자에게 배치되어 있습니다.'}</p>
        ) : board.tasks.length === 0 ? (
          <p className="text-sm text-gray-300 py-2">{adminUnlocked ? '업무 버튼이 없습니다. 위에서 업무를 추가하거나 주간근무 업무를 가져오세요.' : '등록된 업무가 없습니다.'}</p>
        ) : (
          <div className="space-y-3">
            {[
              { key: 'periodic', title: '🔁 주기적 업무', sub: '일일·주간·월간 — 정해진 주기에 반복', box: 'border-sky-200 bg-sky-50/40', head: 'text-sky-700', list: groups.filter(g => g.kind) },
              { key: 'oneoff', title: '📌 비주기적 업무', sub: '기타 — 마감기한·완료표시로 관리', box: 'border-gray-300 bg-gray-50/70', head: 'text-gray-600', list: groups.filter(g => !g.kind) },
            ].filter(sec => sec.list.length > 0).map(sec => (
            <div key={sec.key} className={`rounded-lg border px-3 py-2.5 ${sec.box}`}>
              <p className={`text-xs font-bold mb-2 ${sec.head}`}>{sec.title} <span className="font-normal text-gray-400">{sec.sub}</span></p>
              <div className="space-y-2.5">
            {sec.list.map(g => (
              <div key={g.kind || 'etc'} className="flex items-start gap-2">
                <span className="shrink-0 w-14 text-[11px] font-semibold text-gray-400 pt-2">{KIND_LABEL[g.kind]}</span>
                <div className="flex flex-wrap gap-2">
                  {g.tasks.map(t => {
                    const ws = workersOf(t.id);
                    return (
                      <div key={t.id}
                        draggable={adminUnlocked}
                        onDragStart={e => startDrag(e, { kind: 'palette', taskId: t.id })}
                        onClick={() => openTask(t)}
                        onMouseEnter={e => showTip(e, t, null)} onMouseLeave={() => setTip(null)}
                        className={`inline-flex items-center gap-1.5 pl-3 pr-1.5 py-1.5 rounded-lg border text-sm font-medium select-none shadow-sm ${ws.length > 0 ? 'border-green-400 bg-green-100 text-green-900' : 'border-gray-300 bg-gray-50 text-gray-700'} ${adminUnlocked ? 'cursor-grab active:cursor-grabbing hover:brightness-95' : ''}`}>
                        {/* 구분 버튼 — 누를 때마다 일일 → 주간 → 월간 → 기타 순으로 바뀐다 */}
                        <button type="button" onClick={e => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); setKindMenu({ id: t.id, x: r.left, y: r.bottom + 4 }); }} disabled={!adminUnlocked}
                          title={adminUnlocked ? '구분 변경 (눌러서 선택)' : badgeShort(t)}
                          className={`shrink-0 text-[10px] leading-none font-bold px-1.5 py-1 rounded border ${badgeCls(t)} ${adminUnlocked ? 'hover:brightness-95' : 'cursor-default'}`}>{badgeShort(t)}</button>
                        <span>{t.name}</span>
                        {t.kind ? <span className="text-[10px] text-gray-400 whitespace-nowrap" title="주기">⏰{scheduleLabel(t)}</span> : t.due ? <span className="text-[10px] text-gray-400 whitespace-nowrap" title="마감기한">📅마감 {t.due.slice(5).replace('-', '/')}</span> : null}
                        {t.note && <span className="text-[10px]" title={t.note}>📝</span>}
                        {t.showOnCalendar !== false && <span className="text-[11px]" title="월별 모니터링 일정에 표시됩니다">📆</span>}
                        {/* 배치된 근무자를 그 사람의 색 점으로 표시 */}
                        {ws.length > 0 && (
                          <span className="inline-flex items-center gap-0.5" title={`배치: ${ws.join(', ')}`}>
                            {ws.map(w => <span key={w} className={`w-2.5 h-2.5 rounded-full ${colorOf(w).dot}`} />)}
                          </span>
                        )}
                        {(t.backups || []).length > 0 && (
                          <span className="inline-flex items-center gap-0.5 text-[9px] font-bold text-gray-500" title={`부(대체 담당): ${t.backups.join(', ')}`}>부
                            {t.backups.map(w => <span key={w} className={`w-2 h-2 rounded-full ${colorOf(w).dot} opacity-70`} />)}
                          </span>
                        )}
                        {t.rotation?.on && <span className="text-[10px] px-1 rounded bg-indigo-100 text-indigo-700 font-semibold" title={`로테이션: ${rotationLabel(t.rotation)}`}>🔄 {rotationLabel(t.rotation)}</span>}
                        {adminUnlocked && ws.length > 0 && <button onClick={e => { e.stopPropagation(); clearAssignments(t); }} className="text-gray-400 hover:text-red-500 text-xs leading-none px-0.5" title="배정 모두 해제 (업무 버튼은 남습니다)">✕</button>}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
              </div>
            </div>
            ))}
          </div>
        )}
      </div>

      {/* 완료 목록 — 비주기(기타) 업무를 완료 표시하면 표에서 빠지고 완료한 날짜와 함께 여기에 남는다(관리자에게만 보인다) */}
      {adminUnlocked && (() => {
        const rows = doneList.filter(x => x.done && x.date === '*') // date '*' = 비주기(기타) 업무의 완료
          .sort((p, q) => String(q.doneAt || '').localeCompare(String(p.doneAt || '')) || String(q.updatedAt || '').localeCompare(String(p.updatedAt || '')))
          .slice(0, 200);
        return (
          <div className="rounded-xl border border-green-200 bg-white p-4 mb-5">
            <button type="button" onClick={() => setDoneOpen(o => !o)} className="flex items-center gap-2 text-sm font-semibold text-gray-700 w-full text-left">
              <span>✅ 비주기적 업무 완료 목록 ({rows.length})</span>
              <span className="text-[11px] font-normal text-gray-400">완료 표시한 비주기적 업무는 표에서 빠지고 완료한 날짜와 함께 여기에 남습니다 · 관리자에게만 보입니다</span>
              <span className="ml-auto text-gray-400 text-xs">{doneOpen ? '▲ 접기' : '▼ 펼치기'}</span>
            </button>
            {doneOpen && (rows.length === 0 ? (
              <p className="text-sm text-gray-300 py-3">완료한 비주기적 업무가 없습니다.</p>
            ) : (
              <div className="mt-3 max-h-80 overflow-y-auto rounded-lg border border-gray-100">
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 text-[11px] text-gray-500 sticky top-0">
                    <tr><th className="text-left font-medium px-3 py-1.5 w-28">완료일</th><th className="text-left font-medium px-2 py-1.5">업무</th><th className="text-left font-medium px-2 py-1.5 w-28">근무자</th><th className="w-20" /></tr>
                  </thead>
                  <tbody>
                    {rows.map(x => {
                      const tk = taskById.get(x.taskId);
                      const nm = x.name || tk?.name || x.taskId;
                      // 구분 배지: 지금 업무의 구분 → 완료할 때 남긴 구분 → 없으면 '기타'
                      const bt = { kind: '', cat: tk ? (tk.cat || '') : (x.cat || '') };
                      return (
                        <tr key={x.id} className="border-t border-gray-100 hover:bg-gray-50">
                          <td className="px-3 py-1.5 text-gray-700 tabular-nums">{x.doneAt || (x.updatedAt || '').slice(0, 10)}</td>
                          <td className="px-2 py-1.5">
                            <span className={`mr-1.5 text-[10px] leading-none font-bold px-1.5 py-1 rounded border ${badgeCls(bt)}`}>{badgeShort(bt)}</span>
                            <span className="text-gray-800">{nm}</span>
                          </td>
                          <td className="px-2 py-1.5"><span className="inline-flex items-center gap-1"><span className={`w-2 h-2 rounded-full ${colorOf(x.who).dot}`} />{x.who}</span></td>
                          <td className="px-2 py-1.5 text-right">
                            <button type="button" onClick={() => toggleDone(x.who, '*', x.taskId, true, { name: nm, kind: '', cat: bt.cat })} className="text-[11px] px-2 py-0.5 rounded border border-gray-300 text-gray-500 hover:bg-white hover:text-blue-600" title="완료를 취소하고 표로 되돌립니다">되돌리기</button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ))}
          </div>
        );
      })()}

      {/* 업무 칩 툴팁 — 라벨/값을 두 칸으로 맞춰 정리해서 보여준다 */}
      {tip && !taskDlg && !kindMenu && (() => {
        const t = taskById.get(tip.id);
        if (!t) return null;
        const rs = rotOf(t);
        const who = tip.who;
        const pr = !t.kind && who ? prOf(t, who, rs) : null;
        const due = t.kind ? '' : (pr?.due || t.due || '');
        const dl = due ? dueLabel(due, pr?.status) : null;
        const ws = workersOf(t.id);
        const md = (d) => d.slice(5).replace('-', '/');
        const Row = ({ label, children }) => (
          <div className="grid grid-cols-[3.75rem_1fr] gap-x-2 items-baseline py-[3px]">
            <span className="text-[11px] text-gray-400">{label}</span>
            <div className="text-xs text-gray-100 min-w-0 break-words">{children}</div>
          </div>
        );
        return (
          <div className="fixed z-[280] w-[18.5rem] pointer-events-none rounded-xl bg-gray-900/95 text-white shadow-2xl ring-1 ring-white/10 backdrop-blur px-3.5 py-3"
            style={{ left: tip.x, ...(tip.up ? { bottom: window.innerHeight - tip.top } : { top: tip.y }) }}>
            <div className="flex items-center gap-2 pb-2 mb-1 border-b border-white/10">
              <span className={`shrink-0 text-[10px] leading-none font-bold px-1.5 py-1 rounded border ${badgeCls(t)}`}>{badgeShort(t)}</span>
              <span className="text-sm font-semibold break-words min-w-0">{t.name}</span>
            </div>
            <Row label="정 담당">
              {ws.length ? (
                <span className="inline-flex flex-wrap gap-x-2.5 gap-y-0.5">
                  {ws.map(w => <span key={w} className="inline-flex items-center gap-1"><span className={`w-2 h-2 rounded-full ${colorOf(w).dot}`} />{w}</span>)}
                </span>
              ) : <span className="text-gray-400">배치 없음</span>}
            </Row>
            {(t.backups || []).length > 0 && (
              <Row label="부 담당">
                <span className="inline-flex flex-wrap gap-x-2.5 gap-y-0.5">
                  {t.backups.map(w => <span key={w} className="inline-flex items-center gap-1"><span className={`w-2 h-2 rounded-full ${colorOf(w).dot}`} />{w}</span>)}
                </span>
              </Row>
            )}
            {t.kind ? <Row label="주기">{scheduleLabel(t)}</Row> : <Row label="마감">{due ? <>{due}{dl && <span className={`ml-1.5 font-semibold ${dl.cls.includes('red') ? 'text-red-300' : dl.cls.includes('yellow') ? 'text-yellow-300' : 'text-gray-400'}`}>{dl.text}</span>}</> : <span className="text-gray-400">없음</span>}</Row>}
            {pr && <Row label="상태">{STATUS.find(x => x[0] === pr.status)?.[1]}</Row>}
            {who && testDateOf(t.id, who) && <Row label="시험 예정일"><span className="text-red-300 font-semibold">{testDateOf(t.id, who)}</span></Row>}
            {rs && (
              <>
                <Row label="로테이션">{rotationLabel(t.rotation)}</Row>
                <Row label="이번 주기">{md(rs.startDate)} ~ {md(rs.endDate)}</Row>
                <Row label="다음 담당">
                  <div className="space-y-0.5">
                    {rs.upcoming.slice(0, 3).map(u => (
                      <div key={u.k} className="flex items-center gap-1.5">
                        <span className="text-gray-400 tabular-nums w-[2.4rem]">{md(u.startDate)}</span>
                        <span className={`w-2 h-2 rounded-full ${colorOf(u.worker).dot}`} />{u.worker}
                      </div>
                    ))}
                  </div>
                </Row>
              </>
            )}
            {t.note && <Row label="메모"><span className="whitespace-pre-wrap">{t.note.length > 120 ? t.note.slice(0, 120) + '…' : t.note}</span></Row>}
            <p className="text-[10px] text-gray-500 mt-2 pt-2 border-t border-white/10">클릭: 상세정보{t.kind || adminUnlocked ? ' · 더블클릭: 완료 표시' : ''}{adminUnlocked ? ' · 끌어서 배치' : ''}</p>
          </div>
        );
      })()}

      {/* 예정업무 작성/수정 창 */}
      {noteDlg && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/40" onClick={() => setNoteDlg(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-[28rem] max-w-[95vw] p-5" onClick={e => e.stopPropagation()}>
            <h3 className="text-base font-bold text-purple-800 mb-3">📝 {noteDlg.id ? '예정업무 수정' : '예정업무 추가'}</h3>
            <textarea autoFocus value={noteDlg.text} rows={5} spellCheck={false} onChange={e => setNoteDlg(d => ({ ...d, text: e.target.value }))}
              onKeyDown={e => { if (e.key === 'Escape') setNoteDlg(null); }}
              placeholder="예정업무 내용 (예: 장비 점검, 일정 변경, 인수인계 사항)" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-purple-400" />
            <div className="flex items-center gap-2 mt-3">
              <label className="text-xs text-gray-500">예정일</label>
              <input type="date" value={noteDlg.due || ''} onChange={e => setNoteDlg(d => ({ ...d, due: e.target.value }))} className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
              {noteDlg.due && <button type="button" onClick={() => setNoteDlg(d => ({ ...d, due: '' }))} className="text-xs text-gray-500 px-2 py-1 rounded hover:bg-gray-100">지우기</button>}
              <span className="text-[11px] text-gray-400">정하면 D-day로 표시됩니다</span>
            </div>
            <div className="flex gap-2 justify-end mt-4">
              {noteDlg.id && <button type="button" onClick={() => { const id = noteDlg.id; setNoteDlg(null); removeNoteItem(id); }} className="mr-auto px-3 py-2 text-sm text-red-600 bg-red-50 rounded-lg hover:bg-red-100">삭제</button>}
              <button type="button" onClick={() => setNoteDlg(null)} className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">취소</button>
              <button type="button" disabled={!noteDlg.text.trim()} onClick={saveNoteItem} className="px-4 py-2 text-sm font-semibold text-white bg-purple-600 rounded-lg hover:bg-purple-700 disabled:opacity-40">저장</button>
            </div>
          </div>
        </div>
      )}

      {/* 시험 예정일 입력 창 — 적격성평가에서 '시험 예정'을 고르거나 제목 옆 날짜를 누르면 열린다 */}
      {testDlg && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/40" onClick={() => setTestDlg(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-[22rem] max-w-[95vw] p-5" onClick={e => e.stopPropagation()}>
            <h3 className="text-base font-bold text-gray-900 mb-0.5">🧪 시험 예정일</h3>
            <p className="text-sm text-gray-500 mb-3 break-words">{testDlg.name} · {testDlg.who}</p>
            <input type="date" autoFocus value={testDlg.date} onChange={e => setTestDlg(d => ({ ...d, date: e.target.value }))}
              onKeyDown={e => { if (e.key === 'Enter' && testDlg.date) { const d = testDlg; setTestDlg(null); changeStage(d.who, d.taskId, TEST_STAGE, d.date); } }}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm mb-1" />
            <p className="text-[11px] text-gray-400 mb-4">입력하면 진행 단계가 '시험 예정'으로 바뀌고, 제목 옆에 빨간 글씨로 날짜가 표시됩니다.</p>
            <div className="flex gap-2 justify-end">
              <button type="button" onClick={() => setTestDlg(null)} className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">취소</button>
              <button type="button" disabled={!testDlg.date} onClick={() => { const d = testDlg; setTestDlg(null); changeStage(d.who, d.taskId, TEST_STAGE, d.date); }}
                className="px-4 py-2 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-40">저장</button>
            </div>
          </div>
        </div>
      )}

      {/* 개인 업무 추가/수정 창 — 각자 자기 업무를 추가한다(적격성평가·청구서는 진행 단계를 고를 수 있다) */}
      {myDlg && (() => {
        const d = myDlg.draft; const set = (patch) => setMyDlg(p => ({ ...p, draft: { ...p.draft, ...patch } }));
        return (
          <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/40" onClick={() => setMyDlg(null)}>
            <div className="bg-white rounded-2xl shadow-2xl w-[26rem] max-w-[95vw] p-5" onClick={e => e.stopPropagation()}>
              <h3 className="text-base font-bold text-gray-900 mb-0.5">📋 {myDlg.id ? '내 업무 수정' : '업무 추가'}</h3>
              <p className="text-xs text-gray-500 mb-3">{myDlg.who}님의 개인 업무</p>
              <label className="block text-xs text-gray-500 mb-1">업무명</label>
              <input autoFocus value={d.name} onChange={e => set({ name: e.target.value })} onKeyDown={e => { if (e.key === 'Enter') saveMy(); if (e.key === 'Escape') setMyDlg(null); }}
                placeholder="업무명" spellCheck={false} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm mb-3 focus:outline-none focus:ring-2 focus:ring-blue-400" />
              <div className="flex gap-3 mb-3">
                <div className="flex-1">
                  <label className="block text-xs text-gray-500 mb-1">구분</label>
                  <select value={d.cat} onChange={e => set({ cat: e.target.value })} className="w-full border border-gray-300 rounded-lg px-2 py-2 text-sm">
                    <option value="">기타</option><option value="qual">적격성평가</option><option value="calib">교정</option><option value="bill">청구서</option>
                  </select>
                </div>
                <div className="flex-1">
                  <label className="block text-xs text-gray-500 mb-1">마감기한 (선택)</label>
                  <input type="date" value={d.due} onChange={e => set({ due: e.target.value })} className="w-full border border-gray-300 rounded-lg px-2 py-2 text-sm" />
                </div>
              </div>
              {CAT_STAGES[d.cat] && <p className="text-[11px] text-gray-400 -mt-1 mb-3">진행 단계: {CAT_STAGES[d.cat].join(' → ')} — 업무 칸에서 직접 고릅니다.</p>}
              <label className="block text-xs text-gray-500 mb-1">메모</label>
              <textarea value={d.note} rows={3} onChange={e => set({ note: e.target.value })} placeholder="업무 내용·주의사항 등" spellCheck={false}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-blue-400" />
              <div className="flex gap-2 justify-end mt-4">
                {myDlg.id && <button type="button" onClick={() => { const id = myDlg.id; setMyDlg(null); removeMy(id); }} className="mr-auto px-3 py-2 text-sm text-red-600 bg-red-50 rounded-lg hover:bg-red-100">삭제</button>}
                <button type="button" onClick={() => setMyDlg(null)} className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">취소</button>
                <button type="button" disabled={!d.name.trim()} onClick={saveMy} className="px-4 py-2 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-40">{myDlg.id ? '저장' : '추가'}</button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 확인 창 */}
      {confirmDlg && (
        <div className="fixed inset-0 z-[400] flex items-center justify-center bg-black/40" onClick={() => setConfirmDlg(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-[24rem] max-w-[95vw] p-5" onClick={e => e.stopPropagation()}>
            <p className="text-sm text-gray-800 whitespace-pre-line mb-4">{confirmDlg.message}</p>
            <div className="flex gap-2 justify-end">
              <button type="button" onClick={() => setConfirmDlg(null)} className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">취소</button>
              <button type="button" autoFocus onClick={() => { const f = confirmDlg.onYes; setConfirmDlg(null); f(); }} className="px-4 py-2 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700">확인</button>
            </div>
          </div>
        </div>
      )}

      {/* 직원 관리 창 */}
      {staffDlg && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/40" onClick={() => setStaffDlg(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-[24rem] max-w-[95vw] p-5" onClick={e => e.stopPropagation()}>
            <h3 className="text-base font-bold text-gray-900 mb-1">👥 직원 관리</h3>
            <p className="text-xs text-gray-500 mb-3">개인별 업무표에 칸으로 나오는 근무자입니다. 이름은 로그인 아이디와 같게 적어야 본인 업무로 인식됩니다.</p>
            <div className="flex flex-wrap gap-1.5 mb-3 min-h-[2rem]">
              {staff.map(n => (
                <span key={n} className="inline-flex items-center gap-1 pl-2.5 pr-1.5 py-1 rounded-full bg-gray-100 border border-gray-200 text-sm text-gray-700">
                  {n}
                  <button type="button" className="text-gray-400 hover:text-red-500 text-xs leading-none px-0.5" title="삭제"
                    onClick={() => askConfirm(`"${n}"님을 직원 목록에서 삭제할까요? 이미 배치된 업무는 그대로 남지만 칸은 없어집니다.`, () => saveStaff(staff.filter(x => x !== n), `${n}님을 삭제했습니다.`))}>✕</button>
                </span>
              ))}
              {staff.length === 0 && <span className="text-xs text-gray-300">등록된 직원이 없습니다.</span>}
            </div>
            <div className="flex gap-2">
              <input autoFocus value={staffDlg.input} onChange={e => setStaffDlg({ input: e.target.value })} placeholder="추가할 직원 이름" spellCheck={false}
                onKeyDown={e => { if (e.key === 'Enter' && staffDlg.input.trim()) { const nm = staffDlg.input.trim(); if (!staff.includes(nm)) saveStaff([...staff, nm], `${nm}님을 추가했습니다.`); setStaffDlg({ input: '' }); } }}
                className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
              <button type="button" disabled={!staffDlg.input.trim() || staff.includes(staffDlg.input.trim())}
                onClick={() => { const nm = staffDlg.input.trim(); saveStaff([...staff, nm], `${nm}님을 추가했습니다.`); setStaffDlg({ input: '' }); }}
                className="px-4 py-2 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-40">추가</button>
            </div>
            <div className="flex justify-end mt-4">
              <button type="button" onClick={() => setStaffDlg(null)} className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">닫기</button>
            </div>
          </div>
        </div>
      )}

      {/* 구분 선택 메뉴 */}
      {kindMenu && (() => {
        const mt = taskById.get(kindMenu.id);
        return (
          <div className="fixed inset-0 z-[290]" onClick={() => setKindMenu(null)}>
            <div className="absolute bg-white rounded-lg shadow-xl border border-gray-200 py-1 w-44" style={{ left: Math.min(kindMenu.x, window.innerWidth - 160), top: kindMenu.y }} onClick={e => e.stopPropagation()}>
              {[...KIND_ORDER, 'cat:qual', 'cat:calib', 'cat:bill'].map(k => {
                const isCat = k.startsWith('cat:');
                const cur = mt ? kindValue(mt) : '';
                const lbl = isCat ? CAT_LABEL[k.slice(4)] : KIND_SHORT[k];
                const cls = isCat ? CAT_BADGE[k.slice(4)] : KIND_BADGE[k];
                const text = isCat ? CAT_LABEL[k.slice(4)] : (k ? { daily: '일일점검', weekly: '주간점검', monthly: '월간점검' }[k] : '비주기(기타)');
                return (
                  <button key={k || 'etc'} type="button" onClick={() => setKind(kindMenu.id, k)}
                    className={`w-full flex items-center gap-2 px-3 py-1.5 text-sm text-left hover:bg-gray-50 ${cur === k ? 'font-semibold text-blue-600' : 'text-gray-700'}`}>
                    <span className={`text-[10px] leading-none font-bold px-1.5 py-1 rounded border ${cls}`}>{lbl}</span>
                    {text}{cur === k ? ' ✓' : ''}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })()}

      {/* 업무 상세 창 — 주간근무 목록처럼 업무명·알림시간 등을 입력한다 */}
      {taskDlg && (() => {
        const d = taskDlg.draft; const cur = taskDlg.id ? taskById.get(taskDlg.id) : null;
        const set = (patch) => setTaskDlg(p => ({ ...p, draft: { ...p.draft, ...patch } }));
        const ro = !adminUnlocked;
        const closeIt = () => setTaskDlg(null);
        return (
          <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/40" onClick={closeIt}>
            <div className="bg-white rounded-2xl shadow-2xl w-[32rem] max-w-[95vw] max-h-[92vh] overflow-y-auto p-5" onClick={e => e.stopPropagation()}>
              <h3 className="text-base font-bold text-gray-900 mb-3">{taskDlg.id ? '📋 업무 상세정보' : '📋 새 업무 추가'}</h3>
              <label className="block text-xs text-gray-500 mb-1">업무명</label>
              <input autoFocus={!ro} value={d.name} disabled={ro} spellCheck={false} onChange={e => set({ name: e.target.value })}
                onKeyDown={e => { if (e.key === 'Enter' && !ro) saveTask(); if (e.key === 'Escape') closeIt(); }}
                placeholder="업무명" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm mb-3 focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-50" />
              <div className="mb-3">
                <label className="block text-xs text-gray-500 mb-1">구분</label>
                <select value={kindValue(d)} disabled={ro} onChange={e => { const v = e.target.value; set(v.startsWith('cat:') ? { kind: '', cat: v.slice(4) } : { kind: v, cat: '' }); }}
                  className="w-full border border-gray-300 rounded-lg px-2 py-2 text-sm disabled:bg-gray-50">
                  <option value="">기타</option><option value="daily">일일점검</option><option value="weekly">주간점검</option><option value="monthly">월간점검</option>
                  <option value="cat:qual">적격성평가</option><option value="cat:calib">교정</option><option value="cat:bill">청구서</option>
                </select>
                {CAT_STAGES[d.cat] && !d.kind && <p className="text-[11px] text-gray-400 mt-1">진행 단계: {CAT_STAGES[d.cat].join(' → ')} (담당자가 각자 고릅니다, 마지막 단계면 끝난 것으로 봅니다)</p>}
              </div>
              {/* 구분에 따른 주기 설정: 일일 = 매일 몇 시 / 주간 = 무슨 요일 몇 시 / 월간 = 며칠 몇 시 */}
              {d.kind && (
                <div className="mb-3 rounded-lg border border-gray-200 bg-gray-50/70 px-3 py-2.5">
                  <p className="text-xs font-semibold text-gray-600 mb-2">⏰ 주기 설정 <span className="font-normal text-gray-400">— {scheduleLabel({ kind: d.kind, alarmTime: d.alarmTime, dow: d.dow, monthDay: d.monthDay, weekdaysOnly: d.weekdaysOnly })}</span></p>
                  <div className="flex items-center gap-2 flex-wrap text-sm">
                    {d.kind === 'daily' && <span className="text-gray-600">매일</span>}
                    {d.kind === 'weekly' && (
                      <>
                        <span className="text-gray-600">매주</span>
                        <div className="inline-flex rounded-lg overflow-hidden border border-gray-300">
                          {DOW_NAMES.map((n, i) => (
                            <button key={i} type="button" disabled={ro} onClick={() => set({ dow: i })}
                              className={`px-2 py-1 text-xs font-medium border-r last:border-r-0 border-gray-300 ${(d.dow ?? 1) === i ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-100'}`}>{n}</button>
                          ))}
                        </div>
                        <span className="text-gray-600">요일</span>
                      </>
                    )}
                    {d.kind === 'monthly' && (
                      <>
                        <span className="text-gray-600">매월</span>
                        <select value={d.monthDay ?? 'edge'} disabled={ro} onChange={e => set({ monthDay: e.target.value === 'edge' || e.target.value === 'last' ? e.target.value : parseInt(e.target.value) })}
                          className="border border-gray-300 rounded-lg px-2 py-1 text-sm bg-white">
                          <option value="edge">1일과 말일</option>
                          {Array.from({ length: 31 }, (_, i) => i + 1).map(n => <option key={n} value={n}>{n}일</option>)}
                          <option value="last">말일</option>
                        </select>
                      </>
                    )}
                    <input type="time" value={d.alarmTime} disabled={ro} onChange={e => set({ alarmTime: e.target.value })}
                      className="border border-gray-300 rounded-lg px-2 py-1 text-sm bg-white" />
                    <span className="text-gray-600">에</span>
                  </div>
                  {d.kind === 'daily' && (
                    <label className="flex items-center gap-1.5 mt-2 text-xs text-gray-600 cursor-pointer select-none">
                      <input type="checkbox" disabled={ro} checked={d.weekdaysOnly !== false} onChange={e => set({ weekdaysOnly: e.target.checked })} /> 주말·공휴일 제외 (평일만)
                    </label>
                  )}
                </div>
              )}
              {/* 기타 업무는 주기 대신 마감기한과 완료표시를 쓴다 */}
              {!d.kind && (
                <div className="mb-3 rounded-lg border border-gray-200 bg-gray-50/70 px-3 py-2.5">
                  <p className="text-xs font-semibold text-gray-600 mb-2">📅 마감기한 <span className="font-normal text-gray-400">— 완료표시는 근무자 칸의 업무에서 합니다</span></p>
                  <div className="flex items-center gap-2">
                    <input type="date" value={d.due || ''} disabled={ro} onChange={e => set({ due: e.target.value })}
                      className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm bg-white disabled:bg-gray-50" />
                    {d.due && !ro && <button type="button" onClick={() => set({ due: '' })} className="text-xs text-gray-500 px-2 py-1 rounded hover:bg-gray-200">지우기</button>}
                    {!d.due && <span className="text-[11px] text-gray-400">정하지 않으면 마감 없음{d.rot?.on ? '(로테이션이면 주기 끝날)' : ''}</span>}
                  </div>
                </div>
              )}
              <label className={`flex items-center gap-1.5 mb-3 text-sm text-gray-700 select-none ${ro ? 'opacity-60' : 'cursor-pointer'}`}>
                <input type="checkbox" disabled={ro} checked={d.showCal !== false} onChange={e => set({ showCal: e.target.checked })} />
                📆 월별 모니터링 일정에 표시
              </label>
              <label className="block text-xs text-gray-500 mb-1">메모</label>
              <textarea value={d.note} disabled={ro} rows={4} spellCheck={false} onChange={e => set({ note: e.target.value })}
                placeholder="업무 내용·주의사항 등" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-50" />
              <div className="mt-3">
                <p className="text-xs text-gray-500 mb-1"><b className="text-gray-700">정</b> 배치 <span className="text-gray-400">— 체크한 근무자가 주 담당입니다 (끌어다 놓아도 됩니다)</span></p>
                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                  {staff.map(w => (
                    <label key={w} className={`inline-flex items-center gap-1.5 text-sm select-none ${ro ? 'opacity-50' : 'cursor-pointer'}`}>
                      <input type="checkbox" disabled={ro}
                        checked={d.rot.on && cur?.rotation?.on ? (d.curWorker || workersOf(cur.id)[0]) === w : d.assign.includes(w)}
                        onChange={e => { if (d.rot.on && cur?.rotation?.on) { if (e.target.checked) set({ curWorker: w }); } else set({ assign: e.target.checked ? [...d.assign, w] : d.assign.filter(x => x !== w) }); }} />
                      <span className={`w-2.5 h-2.5 rounded-full ${colorOf(w).dot}`} />{w}
                    </label>
                  ))}
                </div>
                {d.rot.on && <p className="text-[11px] text-indigo-500 mt-1">{cur?.rotation?.on ? '로테이션 중에는 이번 주기 담당 한 명만 고를 수 있고, 바꾸면 다음 순서가 그 사람부터 이어집니다.' : '로테이션을 켜면 주기마다 담당이 자동으로 정해집니다(체크한 첫 사람이 1주기 담당).'}</p>}
              </div>
              <div className="mt-3">
                <p className="text-xs text-gray-500 mb-1"><b className="text-gray-700">부</b> 대체 담당 <span className="text-gray-400">— 정 담당자가 연차일 때 이 업무를 대신 맡습니다 (먼저 체크한 사람 우선)</span></p>
                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                  {staff.map(w => {
                    const isMain = d.assign.includes(w) || (cur?.rotation?.on && workersOf(cur.id).includes(w) && d.rot.on);
                    const idx = (d.backups || []).indexOf(w);
                    return (
                      <label key={w} className={`inline-flex items-center gap-1.5 text-sm select-none ${ro || isMain ? 'opacity-40' : 'cursor-pointer'}`} title={isMain ? '정 담당자는 부로 지정할 수 없습니다' : ''}>
                        <input type="checkbox" disabled={ro || isMain} checked={idx >= 0}
                          onChange={e => set({ backups: e.target.checked ? [...(d.backups || []), w] : (d.backups || []).filter(x => x !== w) })} />
                        <span className={`w-2.5 h-2.5 rounded-full ${colorOf(w).dot}`} />{w}
                        {idx >= 0 && <span className="text-[10px] font-bold text-gray-500">{idx + 1}순위</span>}
                      </label>
                    );
                  })}
                </div>
              </div>
              <div className="mt-3 pt-3 border-t border-gray-100">
                <p className="text-sm font-semibold text-gray-700 mb-2">🔄 로테이션</p>
                <div className={ro ? 'pointer-events-none opacity-70' : ''}>{rotationForm({ ...(cur || {}), id: taskDlg.id }, d.rot, (patch) => set({ rot: { ...d.rot, ...patch } }))}</div>
              </div>
              <div className="flex gap-2 justify-end mt-4">
                {!ro && cur && <button onClick={() => { closeIt(); removeTask(cur.id); }} className="mr-auto px-3 py-2 text-sm text-red-600 bg-red-50 rounded-lg hover:bg-red-100">삭제</button>}
                <button onClick={closeIt} className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">{ro ? '닫기' : '취소'}</button>
                {!ro && <button onClick={saveTask} disabled={!d.name.trim()} className="px-4 py-2 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-40">{taskDlg.id ? '저장' : '추가'}</button>}
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
