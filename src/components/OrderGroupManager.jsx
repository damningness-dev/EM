import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react';
import { upsertZone, deleteZone, upsertGroup, deleteGroup, fetchScheduleConfig, saveScheduleConfig, scanDeletedZones, restoreDeletedZones, fetchCompletions, fetchHolidays, fetchBlockedDates, fetchZoneScheduleHistory, syncAfterChange } from '../lib/api';
import { GRADE_PRIORITY, DEFAULT_SCHEDULE_SPECS, setScheduleConfig, getScheduleConfig, buildHolidayMap, computeCascadeSchedules, calcMeasurements, calcEndDate, zoneScheduleKey, computePhaseCount, totalCount, UNIT_DAYS, MAJOR_CATS, getMajorCat, isCombinedCat } from '../lib/schedule';
import { GRADE_COLORS, CLEAN_GRADES, CLEAN_GRADE_COLORS } from '../data/initialData';

const CYCLE_UNITS = [
  { value: 'day',     label: '일' },
  { value: 'week',    label: '주' },
  { value: 'month',   label: '개월' },
  { value: 'quarter', label: '분기' },
  { value: 'half',    label: '반기' },
  { value: 'year',    label: '년' },
];
const DURATION_UNITS = [
  { value: 'day',   label: '일' },
  { value: 'week',  label: '주' },
  { value: 'month', label: '월' },
  { value: 'year',  label: '년' },
];
const CYCLE_GRADES = ['P1', 'P2', 'P3', '유지관리'];
// 질소가스·압축공기 대분류는 부유균/낙하균/표면균/부유입자를 통합 측정값 하나로 관리(부유균 칸에 저장).
const COMBINED_CATS = { includes: (c) => isCombinedCat(c) };
const BUILTIN_CATS = MAJOR_CATS; // 공조·압축공기·질소가스·용수 (삭제 불가 대분류)
const PROGRESSION = ['P1', 'P2', 'P3', '유지관리'];
const GRADES = ['P1', 'P2', 'P3', '유지관리', 'OQ', 'PQ'];

function buildOrderedGroups(zones) {
  const map = {};
  zones.forEach(zone => {
    const key = `${zone.category}|||${zone.name}`;
    if (!map[key]) map[key] = { name: zone.name, category: zone.category, key, zones: [] };
    map[key].zones.push(zone);
  });
  Object.values(map).forEach(g => {
    g.zones.sort((a, b) => (GRADE_PRIORITY[b.grade] || 0) - (GRADE_PRIORITY[a.grade] || 0));
  });
  const arr = Object.values(map);
  arr.sort((a, b) => (Math.min(...a.zones.map(z => z.sort_order ?? 1e9)) - Math.min(...b.zones.map(z => z.sort_order ?? 1e9))) || a.name.localeCompare(b.name));
  return arr;
}


// 셀 세로 구분선
function cellBorder(sel) {
  return sel ? 'border-r border-blue-400/40' : 'border-r border-gray-100';
}

// 컬럼 정의 — 헤더 드래그로 순서 변경, 우측 핸들로 너비 조절
const COL_DEFS = {
  num:         { label: '#',        width: 36 },
  name:        { label: '구역명',    width: 200 },
  category:    { label: '분류',      width: 60 },
  clean_grade: { label: '청정등급',  width: 70 },
  start:       { label: '시작일',    width: 92 },
  startnum:    { label: '시작회차',  width: 62 },
  end:         { label: '종료예정일', width: 92 },
  dday:        { label: 'D-day',     width: 64 },
  float:       { label: '부유균',    width: 48 },
  fall:        { label: '낙하균',    width: 48 },
  surface:     { label: '표면균',    width: 48 },
  particle:    { label: '부유입자',  width: 52 },
  count:       { label: '측정횟수',  width: 64 },
  progress:    { label: '진행상황',  width: 72 },
  grade:       { label: '구분',      width: 60 },
};
const DEFAULT_COL_ORDER = Object.keys(COL_DEFS);
const POINT_FIELD = { float: 'points_float', fall: 'points_fall', surface: 'points_surface', particle: 'points_particle' };
const STATUS_STYLE = { '예정': 'bg-gray-100 text-gray-500', '진행중': 'bg-blue-100 text-blue-600', '완료': 'bg-emerald-100 text-emerald-600', '마감': 'bg-slate-200 text-slate-600' };
const HANDLE_W = 32;
const ACTION_W = 44; // 그룹 행의 [마감] 버튼 + 서브행의 ✕ 가 함께 쓰는 폭

function fmtDate(d) {
  return d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : '—';
}
function ddayLabel(n) {
  if (n == null) return '—';
  if (n > 0) return `D-${n}`;
  if (n === 0) return 'D-DAY';
  return `D+${-n}`;
}
function ddayColor(n, sel) {
  if (sel) return 'text-blue-100';
  if (n == null) return 'text-gray-300';
  if (n > 30) return 'text-gray-400';   // 31일 이상 — 회색
  if (n > 7)  return 'text-emerald-600'; // 8~30일 — 초록
  if (n >= 0) return 'text-yellow-500';  // 0~7일 — 노랑
  return 'text-red-500';                 // D+1 이후 — 빨강
}

/**
 * 구역 순서 / 그룹(폴더) 관리 + 측정주기 설정 통합 팝업.
 *
 * props:
 *  - zones, groups: 현재 데이터
 *  - holidayDefs: 공휴일 정의 배열 (cascade schedule 계산용)
 *  - onClose(): 닫기
 *  - onSaved(updatedZones, updatedGroups): 저장 후 부모 데이터 갱신
 */
// scope: 'water' = 용수 구역만(용수모니터링 일정 화면), 'monitoring' = 용수를 뺀 구역(월별 모니터링 일정), 생략 = 전체
export default function OrderGroupManager({ zones, groups, holidayDefs = [], onClose, onSaved, docked = false, scope }) {
  const isWaterCat = (cat) => !!cat && getMajorCat(cat) === '용수';
  const inScope = (z) => (scope === 'water' ? isWaterCat(z.category) : scope === 'monitoring' ? !isWaterCat(z.category) : true);
  const scopeZones = zones.filter(inScope);
  const scopeMajors = scope === 'water' ? ['용수'] : scope === 'monitoring' ? MAJOR_CATS.filter(m => m !== '용수') : MAJOR_CATS;
  const defaultMajor = scopeMajors[0];
  // 폴더(일정그룹): 용수 화면에서 만든 폴더는 scope:'water'로 표시해 월별 모니터링 쪽과 섞이지 않게 한다
  const groupInScope = (g) => {
    const hasWater = (g.zoneIds || []).some(id => { const z = zones.find(x => String(x.id) === String(id)); return z && isWaterCat(z.category); });
    if (scope === 'water') return g.scope === 'water' || hasWater;
    if (scope === 'monitoring') return g.scope !== 'water';
    return true;
  };
  const [activeTab, setActiveTab] = useState('order'); // 'order' | 'cycle' | 'closed'
  const [modalGroups, setModalGroups] = useState(() =>
    buildOrderedGroups(scopeZones.filter(z => !z.closed_at)).map(g => ({
      ...g,
      zones: g.zones.map(z => ({ ...z }))
    }))
  );
  const [modalNamedGroups, setModalNamedGroups] = useState(() =>
    groups.filter(groupInScope).map((g, i) => ({ ...g, zoneIds: [...(g.zoneIds || [])], sort_order: g.sort_order ?? i }))
  );
  // 마감된 구역(구역명 단위) — 순서/그룹 목록에서는 빠지고 "마감 기록" 탭에 남는다.
  const [closedGroups, setClosedGroups] = useState(() => buildOrderedGroups(scopeZones.filter(z => z.closed_at)));
  const [closeDlg, setCloseDlg] = useState(null); // { group, date, note }
  const [closedBusy, setClosedBusy] = useState(false);
  const [closedConfirm, setClosedConfirm] = useState(null); // { type: 'restore'|'delete', group }
  const [modalSelectedIdx, setModalSelectedIdx] = useState(null);
  const [expandedRows, setExpandedRows] = useState(new Set());
  const [folderFilter, setFolderFilter] = useState(null); // null = 전체, or namedGroup id
  const [pos, setPos] = useState(() => {
    try { const s = JSON.parse(localStorage.getItem('em-ogm-pos')); if (s && typeof s.x === 'number') return s; } catch { /* ignore */ }
    return { x: 80, y: 60 };
  });
  const [size, setSize] = useState(() => {
    try { const s = JSON.parse(localStorage.getItem('em-ogm-size')); if (s && typeof s.w === 'number') return s; } catch { /* ignore */ }
    return { w: 980, h: 600 };
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [dragIdx, setDragIdx] = useState(null);
  const [dropIdx, setDropIdx] = useState(null);
  const [dragOverFolder, setDragOverFolder] = useState(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [showNewFolder, setShowNewFolder] = useState(false);
  // 로컬 편집 변경사항 tracking: { zoneId: { ...fields } }
  const [localEdits, setLocalEdits] = useState({});
  // 새 구역 추가 폼
  const [showAddZone, setShowAddZone] = useState(false);
  const [addZoneName, setAddZoneName] = useState('');
  const [addZoneCategory, setAddZoneCategory] = useState(scopeMajors[0]);
  const [addZoneGrade, setAddZoneGrade] = useState('P1');
  const [addZoneCleanGrade, setAddZoneCleanGrade] = useState('A');
  // 폴더 이름 편집
  const [editingFolderId, setEditingFolderId] = useState(null);
  const renamingRef = useRef(false);
  const [folderDelConfirm, setFolderDelConfirm] = useState(null); // 삭제 확인할 폴더
  const [savedNote, setSavedNote] = useState(false); // '저장했습니다' 표시
  // 이름 입력칸이 나타나면 확실히 포커스를 주고 글자를 전체 선택한다(우클릭 메뉴가 닫히는 중이어도 다음 프레임에)
  const focusRenameInput = (el) => { if (el && document.activeElement !== el) requestAnimationFrame(() => { try { el.focus(); el.select(); } catch { /* 무시 */ } }); };
  const [editingFolderName, setEditingFolderName] = useState('');
  // 구역명(그룹) 이름 편집
  const [editingGroupKey, setEditingGroupKey] = useState(null);
  // 순서/그룹 탭 보기 방식 — 'tree'(환경모니터링 › 폴더 › 구역 나무 구조) | 'table'(표). 이 PC에 기억
  const [ogmView, setOgmView] = useState(() => { try { return localStorage.getItem('em-ogm-view') || 'tree'; } catch { return 'tree'; } });
  function changeOgmView(v) { setOgmView(v); try { localStorage.setItem('em-ogm-view', v); } catch { /* 이번 화면에만 */ } }
  const [treeCollapsed, setTreeCollapsed] = useState(() => new Set()); // 접어 둔 폴더 id
  const [treeHideClosed, setTreeHideClosed] = useState(false); // 사용중지(마감) 구역 숨기기
  const [treeSelKey, setTreeSelKey] = useState(null); // 트리에서 고른 구역(구역명 묶음 key)
  const [treeOpenRows, setTreeOpenRows] = useState(() => new Set()); // 펼친 구역(등급별 일정 보기)
  // 완료 일정 되돌리기 — 시작일 등을 바꿔 완료한 회차까지 날짜가 바뀌었을 때, 공유 기록에서 '완료한 그 시점'의 날짜를 찾아 그 날로 고정
  const [doneFix, setDoneFix] = useState(null); // { loading } | { error } | { rows: [{ key, zone, num, cur, to, at }], pick: Set }
  async function scanDoneRestore() {
    setDoneFix({ loading: true });
    try {
      const [comps, hol, blocked] = await Promise.all([fetchCompletions(), fetchHolidays().catch(() => []), fetchBlockedDates().catch(() => [])]);
      const y = new Date().getFullYear();
      const avoid = { ...buildHolidayMap(hol || [], y - 3, y + 6) };
      (blocked || []).forEach(d => { if (!avoid[d]) avoid[d] = '일정비우기'; });
      const curById = new Map([...modalGroups, ...closedGroups].flatMap(g => g.zones).map(z => [String(z.id), z]));
      const byZone = {};
      (comps || []).forEach(c => { if (curById.has(String(c.zoneId))) (byZone[String(c.zoneId)] || (byZone[String(c.zoneId)] = [])).push(c); });
      const ids = Object.keys(byZone);
      if (!ids.length) { setDoneFix({ rows: [], pick: new Set() }); return; }
      const since = ids.flatMap(id => byZone[id].map(c => c.completedAt || '')).filter(Boolean).sort()[0] || '';
      const h = await fetchZoneScheduleHistory(ids, since);
      if (!h?.ok) { setDoneFix({ error: h?.error || '예전 기록을 불러오지 못했습니다' }); return; }
      const revs = h.revisions || []; // 최신 → 예전
      const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const datesOf = new Map();
      const calc = (z) => { if (!datesOf.has(z)) { const m = {}; try { calcMeasurements(z, avoid).forEach(x => { m[x.num] = ymd(x.date); }); } catch { /* ignore */ } datesOf.set(z, m); } return datesOf.get(z); };
      const rows = [];
      ids.forEach(id => {
        const cur = curById.get(id);
        const curDates = calc(cur);
        const curKey = zoneScheduleKey(cur);
        const fallback = revs.find(r => r.zones[id] && zoneScheduleKey(r.zones[id]) !== curKey); // 지금과 일정이 달랐던 가장 최근 모습
        byZone[id].forEach(c => {
          if (cur.done_pins?.[c.num]) return; // 이미 고정된 회차
          const at = c.completedAt || '';
          const rev = (at && revs.find(r => r.at && r.at <= at && r.zones[id])) || fallback;
          if (!rev) return;
          const to = calc(rev.zones[id])[c.num];
          if (to && to !== curDates[c.num]) rows.push({ key: `${id}_${c.num}`, zone: cur, num: c.num, cur: curDates[c.num] || '', to, at: rev.at });
        });
      });
      rows.sort((a, b) => a.zone.name.localeCompare(b.zone.name) || a.num - b.num);
      setDoneFix({ rows, pick: new Set(rows.map(r => r.key)), revCount: revs.length });
    } catch (e) { setDoneFix({ error: e.message || String(e) }); }
  }
  // 일정 변경 기록 — 공유 기록에서 구역마다 예전 일정(시작일·시작 회차·등급·규칙·수동 이동)을 찾아 보여 주고, 고른 것으로 되돌린다
  const [schedHist, setSchedHist] = useState(null); // { loading } | { error } | { rows: [{ zone, versions: [{ key, z, at, dates }] }], pick: { zoneId: versionKey } }
  const SCHED_FIELDS = ['schedule_start', 'start_num', 'grade', 'schedule_overrides', 'monthly_weekday_rule', 'monthly_day_rule', 'custom_spec', 'auto_shift'];
  async function scanSchedHistory() {
    setSchedHist({ loading: true });
    try {
      const [hol, blocked] = await Promise.all([fetchHolidays().catch(() => []), fetchBlockedDates().catch(() => [])]);
      const y = new Date().getFullYear();
      const avoid = { ...buildHolidayMap(hol || [], y - 3, y + 6) };
      (blocked || []).forEach(d => { if (!avoid[d]) avoid[d] = '일정비우기'; });
      const cur = [...modalGroups, ...closedGroups].flatMap(g => g.zones);
      const h = await fetchZoneScheduleHistory(cur.map(z => z.id), '');
      if (!h?.ok) { setSchedHist({ error: h?.error || '예전 기록을 불러오지 못했습니다' }); return; }
      const revs = h.revisions || [];
      const ymd = (d) => `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
      const rows = [];
      cur.forEach(z => {
        const curKey = zoneScheduleKey({ ...z, ...(localEdits[z.id] || {}) });
        const seen = new Map();
        revs.forEach(r => { // 최신 → 예전: 처음 만난 시각 = 그 일정이 마지막으로 쓰인 때
          const old = r.zones[String(z.id)];
          if (!old) return;
          const k = zoneScheduleKey(old);
          if (k === curKey || seen.has(k)) { if (seen.has(k)) seen.get(k).from = r.at; return; }
          let dates = '';
          try { dates = calcMeasurements({ ...old, done_pins: undefined }, avoid).slice(0, 12).map(m => `${m.num}회 ${m.date.getFullYear() % 100}.${ymd(m.date)}`).join(' · '); } catch { /* ignore */ }
          seen.set(k, { key: k, z: old, at: r.at, from: r.at, dates });
        });
        if (seen.size) rows.push({ zone: z, versions: [...seen.values()] });
      });
      rows.sort((a, b) => a.zone.name.localeCompare(b.zone.name) || String(a.zone.grade).localeCompare(String(b.zone.grade)));
      setSchedHist({ rows, pick: {}, revCount: revs.length, oldest: revs[revs.length - 1]?.at || '' });
    } catch (e) { setSchedHist({ error: e.message || String(e) }); }
  }
  async function applySchedHistory() {
    const picks = Object.entries(schedHist?.pick || {}).filter(([, k]) => k);
    setSchedHist(p => ({ ...p, saving: true }));
    try {
      const saved = [];
      for (const [zid, k] of picks) {
        const row = schedHist.rows.find(r => String(r.zone.id) === zid);
        const v = row?.versions.find(x => x.key === k);
        if (!row || !v) continue;
        const next = { ...row.zone, ...(localEdits[row.zone.id] || {}), _restoreSchedule: true, done_pins: null };
        SCHED_FIELDS.forEach(f => { if (v.z[f] === undefined) delete next[f]; else next[f] = v.z[f]; });
        const r = await upsertZone(next);
        if (r) saved.push(r);
      }
      const upd = (g) => ({ ...g, zones: g.zones.map(z => saved.find(x => String(x.id) === String(z.id)) || z) });
      setModalGroups(prev => prev.map(upd));
      setClosedGroups(prev => prev.map(upd));
      setLocalEdits(prev => { const n = { ...prev }; saved.forEach(x => { if (n[x.id]) { const e = { ...n[x.id] }; SCHED_FIELDS.forEach(f => delete e[f]); n[x.id] = e; } }); return n; });
      syncAfterChange().catch(() => {});
      window.electronAPI?.notifyDataChanged?.();
      setSchedHist({ done: saved.length });
    } catch (e) { setSchedHist(p => ({ ...p, saving: false, error: e.message || String(e) })); }
  }
  async function applyDoneRestore() {
    const rows = (doneFix?.rows || []).filter(r => doneFix.pick.has(r.key));
    const byZone = new Map();
    rows.forEach(r => { const e = byZone.get(r.zone.id) || { zone: r.zone, pins: {} }; e.pins[r.num] = r.to; byZone.set(r.zone.id, e); });
    setDoneFix(p => ({ ...p, saving: true }));
    try {
      const saved = [];
      for (const { zone, pins } of byZone.values()) saved.push(await upsertZone({ ...zone, _setPins: true, done_pins: { ...(zone.done_pins || {}), ...pins } }));
      const upd = (g) => ({ ...g, zones: g.zones.map(z => { const sv = saved.find(x => x && String(x.id) === String(z.id)); return sv ? { ...z, done_pins: sv.done_pins } : z; }) });
      setModalGroups(prev => prev.map(upd));
      setClosedGroups(prev => prev.map(upd));
      syncAfterChange().catch(() => {});
      window.electronAPI?.notifyDataChanged?.();
      setDoneFix({ done: rows.length });
    } catch (e) { setDoneFix(p => ({ ...p, saving: false, error: e.message || String(e) })); }
  }
  const [treeDragOver, setTreeDragOver] = useState(null); // 끌어 놓을 폴더 id
  const [editingGroupName, setEditingGroupName] = useState('');
  // 구역 추가 — 시작일 입력 모드
  const [addZoneStartMode, setAddZoneStartMode] = useState('direct'); // 'direct' | 'reverse'
  const [addZoneStartDate, setAddZoneStartDate] = useState('');
  const [addZoneCurrentCount, setAddZoneCurrentCount] = useState(1);
  const [addZoneStartNum, setAddZoneStartNum] = useState(1); // 시작 회차 (입력 시작일 = N번째 측정)
  const [addZonePts, setAddZonePts] = useState({ float: '', fall: '', surface: '', particle: '' }); // 측정포인트
  // 우클릭 컨텍스트 메뉴
  const [contextMenu, setContextMenu] = useState(null); // { x, y, groupIdx }
  const contextMenuRef = useRef(null);
  const [contextMenuStyle, setContextMenuStyle] = useState(null); // 화면을 벗어나지 않도록 보정된 위치
  // 폴더(일정그룹) 이름 우클릭 메뉴 — 이름 변경/삭제/순서 이동
  const [folderContextMenu, setFolderContextMenu] = useState(null); // { x, y, groupId }
  const folderContextMenuRef = useRef(null);
  const [folderContextMenuStyle, setFolderContextMenuStyle] = useState(null);
  // 측정주기 설정 (대분류 → 소분류 2단계)
  const [cycleConfig, setCycleConfig] = useState(() => getScheduleConfig());
  const [cycleMajorTab, setCycleMajorTab] = useState(scopeMajors[0]); // 선택된 대분류
  const [cycleCatTab, setCycleCatTab] = useState(scopeMajors[0]);     // 선택된 분류(대분류 자신 또는 소분류)
  const [newCatName, setNewCatName] = useState('');
  const [renameCatName, setRenameCatName] = useState('');    // 소분류 이름 변경 입력
  // 컬럼 순서 / 너비 (localStorage 영속)
  const [colOrder, setColOrder] = useState(() => {
    try {
      const s = JSON.parse(localStorage.getItem('em-ogm-col-order'));
      if (Array.isArray(s)) {
        const valid = s.filter(k => COL_DEFS[k]);
        DEFAULT_COL_ORDER.forEach(k => { if (!valid.includes(k)) valid.push(k); });
        return valid;
      }
    } catch { /* ignore */ }
    return [...DEFAULT_COL_ORDER];
  });
  const [colWidths, setColWidths] = useState(() => {
    try { const s = JSON.parse(localStorage.getItem('em-ogm-col-widths')); if (s && typeof s === 'object') return s; } catch { /* ignore */ }
    return {};
  });
  const [colDragKey, setColDragKey] = useState(null);
  const [colDropKey, setColDropKey] = useState(null);

  const dragOffset = useRef(null);
  const listRef = useRef(null);

  // 구역 분류 후보 — 이 창의 범위(용수/모니터링)에 맞는 분류만
  const categories = useMemo(() => Object.keys(cycleConfig).filter(c => (scope === 'water' ? getMajorCat(c, cycleConfig) === '용수' : scope === 'monitoring' ? getMajorCat(c, cycleConfig) !== '용수' : true)), [cycleConfig, scope]);

  // 측정주기 설정 동기화
  useEffect(() => {
    fetchScheduleConfig().then(cfg => {
      if (cfg) {
        setScheduleConfig(cfg);
        setCycleConfig(cfg);
        setCycleMajorTab(defaultMajor);
        setCycleCatTab(defaultMajor);
      }
    }).catch(() => {});
  }, [defaultMajor]);

  // 소분류 선택 시 이름변경 입력값 동기화
  useEffect(() => {
    setRenameCatName(MAJOR_CATS.includes(cycleCatTab) ? '' : cycleCatTab);
  }, [cycleCatTab]);

  // 선택 행 자동 스크롤
  useEffect(() => {
    if (modalSelectedIdx === null || !listRef.current) return;
    const row = listRef.current.querySelector(`[data-modal-row="${modalSelectedIdx}"]`);
    if (row) row.scrollIntoView({ block: 'nearest' });
  }, [modalSelectedIdx]);

  // 우클릭 메뉴 click-outside 닫기
  useEffect(() => {
    if (!contextMenu) return;
    function onDown(e) {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target)) {
        setContextMenu(null);
      }
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [contextMenu]);

  // 우클릭 메뉴 위치 보정 — 클릭 지점 아래로 펼쳤을 때 화면(특히 하단) 밖으로
  // 나가면 위쪽으로 펼치고, 그래도 다 안 들어가면 최대 높이를 제한해 스크롤되게 한다.
  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) { setContextMenuStyle(null); return; }
    const margin = 8;
    const rect = contextMenuRef.current.getBoundingClientRect();
    let top = contextMenu.y;
    let left = contextMenu.x;
    if (top + rect.height > window.innerHeight - margin) {
      // 아래쪽에 다 펼칠 공간이 없으면 위쪽으로 펼친다 (클릭 지점을 메뉴 하단에 맞춤)
      top = Math.max(margin, contextMenu.y - rect.height);
    }
    if (left + rect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - margin - rect.width);
    }
    setContextMenuStyle({ left, top, maxHeight: window.innerHeight - margin * 2 });
  }, [contextMenu]);

  // 폴더 이름 우클릭 메뉴 click-outside 닫기
  useEffect(() => {
    if (!folderContextMenu) return;
    function onDown(e) {
      if (folderContextMenuRef.current && !folderContextMenuRef.current.contains(e.target)) {
        setFolderContextMenu(null);
      }
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [folderContextMenu]);

  // 폴더 이름 우클릭 메뉴 위치 보정 (그룹 배정 메뉴와 동일한 방식)
  useLayoutEffect(() => {
    if (!folderContextMenu || !folderContextMenuRef.current) { setFolderContextMenuStyle(null); return; }
    const margin = 8;
    const rect = folderContextMenuRef.current.getBoundingClientRect();
    let top = folderContextMenu.y;
    let left = folderContextMenu.x;
    if (top + rect.height > window.innerHeight - margin) {
      top = Math.max(margin, folderContextMenu.y - rect.height);
    }
    if (left + rect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - margin - rect.width);
    }
    setFolderContextMenuStyle({ left, top, maxHeight: window.innerHeight - margin * 2 });
  }, [folderContextMenu]);

  // 폴더 필터링된 그룹 목록
  const filteredGroups = useMemo(() => {
    if (folderFilter === null) return modalGroups;
    if (folderFilter === '__none__') {
      // 어떤 그룹에도 속하지 않은 구역들
      const allGroupedIds = new Set(modalNamedGroups.flatMap(g => g.zoneIds || []));
      return modalGroups.filter(g => g.zones.some(z => !allGroupedIds.has(z.id)));
    }
    const namedGroup = modalNamedGroups.find(g => String(g.id) === String(folderFilter));
    if (!namedGroup) return modalGroups;
    const ids = new Set(namedGroup.zoneIds || []);
    return modalGroups.filter(g => g.zones.some(z => ids.has(z.id)));
  }, [modalGroups, modalNamedGroups, folderFilter]);

  // 인덱스를 실제 modalGroups 내 인덱스로 변환
  function getRealIdx(filteredIdx) {
    const group = filteredGroups[filteredIdx];
    if (!group) return -1;
    return modalGroups.findIndex(g => g.key === group.key);
  }

  // ─── 순서 이동 ──────────────────────────────────────────────
  function moveModalSelected(dir) {
    if (modalSelectedIdx === null) return;
    const realIdx = getRealIdx(modalSelectedIdx);
    if (realIdx < 0) return;
    const arr = [...modalGroups];
    let newRealIdx;
    if (dir === 'top')         newRealIdx = 0;
    else if (dir === 'up10')   newRealIdx = Math.max(0, realIdx - 10);
    else if (dir === 'up1')    newRealIdx = Math.max(0, realIdx - 1);
    else if (dir === 'down1')  newRealIdx = Math.min(arr.length - 1, realIdx + 1);
    else if (dir === 'down10') newRealIdx = Math.min(arr.length - 1, realIdx + 10);
    else if (dir === 'bottom') newRealIdx = arr.length - 1;
    else return;
    if (newRealIdx === realIdx) return;
    const [item] = arr.splice(realIdx, 1);
    arr.splice(newRealIdx, 0, item);
    setModalGroups(arr);
    // filteredGroups를 재계산하여 새 인덱스를 찾음
    // (간단히 null로 초기화 후 첫 번째 선택)
    setModalSelectedIdx(null);
  }

  function handleModalDrop(e, targetFilteredIdx) {
    e.preventDefault();
    const fromStr = e.dataTransfer.getData('modalDragIdx');
    if (!fromStr) return;
    const fromFilteredIdx = parseInt(fromStr);
    if (!isNaN(fromFilteredIdx) && fromFilteredIdx !== targetFilteredIdx) {
      const fromRealIdx = getRealIdx(fromFilteredIdx);
      const toRealIdx = getRealIdx(targetFilteredIdx);
      if (fromRealIdx < 0 || toRealIdx < 0) return;
      const arr = [...modalGroups];
      const [item] = arr.splice(fromRealIdx, 1);
      arr.splice(toRealIdx, 0, item);
      setModalGroups(arr);
      setModalSelectedIdx(targetFilteredIdx);
    }
    setDragIdx(null); setDropIdx(null);
  }

  function handleFolderDrop(e, namedGroupId) {
    e.preventDefault();
    const fromStr = e.dataTransfer.getData('modalDragIdx');
    if (!fromStr) return;
    const fromFilteredIdx = parseInt(fromStr);
    if (!isNaN(fromFilteredIdx)) {
      const realIdx = getRealIdx(fromFilteredIdx);
      if (realIdx >= 0) modalAssignGroup(realIdx, namedGroupId || '');
    }
    setDragIdx(null); setDragOverFolder(null);
  }

  async function addNewFolder() {
    const name = newFolderName.trim();
    if (!name) return;
    try {
      const saved = await upsertGroup({ name, zoneIds: [], sort_order: modalNamedGroups.length, ...(scope === 'water' ? { scope: 'water' } : {}) });
      setModalNamedGroups(prev => [...prev, saved]);
      setNewFolderName('');
      setShowNewFolder(false);
    } catch (e) { setError('폴더 생성 실패: ' + e.message); }
  }

  async function renameFolder(id, newName) {
    if (renamingRef.current) return; // Enter 뒤 입력칸이 사라지며 생기는 blur로 두 번 저장되지 않게
    renamingRef.current = true;
    setTimeout(() => { renamingRef.current = false; }, 0);
    const name = newName.trim();
    setEditingFolderId(null);
    if (!name) return;
    if (modalNamedGroups.find(mg => String(mg.id) === String(id))?.name === name) return; // 바뀐 게 없으면 저장하지 않음
    try {
      const g = modalNamedGroups.find(mg => String(mg.id) === String(id));
      if (!g) return;
      const saved = await upsertGroup({ ...g, name });
      setModalNamedGroups(prev => prev.map(mg => String(mg.id) === String(id) ? { ...mg, name: saved?.name || name } : mg));
    } catch (e) { setError('이름 변경 실패: ' + e.message); }
  }

  // 폴더 순서 이동 (dir: -1 위로, +1 아래로) — sort_order를 배열 순서에 맞춰 다시 매겨 저장
  async function moveFolder(id, dir) {
    const idx = modalNamedGroups.findIndex(g => String(g.id) === String(id));
    if (idx < 0) return;
    const swapIdx = idx + dir;
    if (swapIdx < 0 || swapIdx >= modalNamedGroups.length) return;
    const next = [...modalNamedGroups];
    [next[idx], next[swapIdx]] = [next[swapIdx], next[idx]];
    const reordered = next.map((g, i) => ({ ...g, sort_order: i }));
    setModalNamedGroups(reordered);
    try { await Promise.all(reordered.map(g => upsertGroup(g))); }
    catch (e) { setError('순서 변경 실패: ' + e.message); }
  }

  async function deleteFolder(id) {
    const g = modalNamedGroups.find(mg => String(mg.id) === String(id));
    if (!g) return;
    // 기본 confirm()은 Electron에서 닫힌 뒤 한동안 입력칸에 글자가 안 들어가는 문제가 있어 화면 안 확인창을 쓴다
    setFolderDelConfirm(g);
  }
  async function doDeleteFolder(id) {
    setFolderDelConfirm(null);
    try {
      await deleteGroup(id);
      setModalNamedGroups(prev => prev.filter(mg => String(mg.id) !== String(id)));
      setFolderFilter(prev => (String(prev) === String(id) ? null : prev));
    } catch (e) { setError('그룹 삭제 실패: ' + e.message); }
  }

  function reverseCalcStartDate(category, grade, currentCount) {
    const phases = cycleConfig[category]?.[grade] || [];
    if (!phases.length || currentCount < 1) return '';
    const phase = phases[0];
    const unit = phase.unit || (phase.type === 'monthly' ? 'month' : phase.type === 'quarterly' ? 'month' : phase.type === 'weekly' ? 'week' : 'day');
    const interval = phase.interval ?? (phase.type === 'quarterly' ? 3 : phase.type === 'biweekly' ? 2 : 1);
    const intervalDays = interval * (UNIT_DAYS[unit] || 1);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const startMs = today.getTime() - (currentCount - 1) * intervalDays * 86400000;
    const d = new Date(startMs);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function modalAssignGroup(realIdx, namedGroupId) {
    const ids = modalGroups[realIdx]?.zones.map(z => z.id) || [];
    setModalNamedGroups(prev => prev.map(g => {
      const has = (g.zoneIds || []).some(id => ids.includes(id));
      const shouldHave = String(g.id) === String(namedGroupId);
      if (has && !shouldHave) return { ...g, zoneIds: g.zoneIds.filter(id => !ids.includes(id)) };
      if (!has && shouldHave) return { ...g, zoneIds: [...new Set([...(g.zoneIds || []), ...ids])] };
      return g;
    }));
  }

  // ─── 로컬 편집 ──────────────────────────────────────────────
  function getZoneValue(zone, field) {
    if (localEdits[zone.id] && field in localEdits[zone.id]) return localEdits[zone.id][field];
    return zone[field];
  }

  function editZoneField(zoneId, field, value) {
    setLocalEdits(prev => ({
      ...prev,
      [zoneId]: { ...(prev[zoneId] || {}), [field]: value }
    }));
  }

  // 통합 측정포인트(질소가스·압축공기) 편집 — 부유균에 저장하고 나머지 3종은 0으로 정리.
  function editCombinedPoint(zoneId, value) {
    const v = value === '' ? null : Number(value);
    setLocalEdits(prev => ({
      ...prev,
      [zoneId]: { ...(prev[zoneId] || {}), points_float: v, points_fall: 0, points_surface: 0, points_particle: 0 }
    }));
  }

  // 구역명(그룹) 이름 변경 — 그룹 내 모든 등급(zone)의 name을 함께 변경
  function renameGroup(groupKey, newName) {
    const name = newName.trim();
    setEditingGroupKey(null);
    if (!name) return;
    const grp = modalGroups.find(g => g.key === groupKey);
    if (!grp || grp.name === name) return;
    const newKey = `${grp.category}|||${name}`;
    const ids = grp.zones.map(z => z.id);
    setModalGroups(prev => prev.map(g => g.key === groupKey
      ? { ...g, name, key: newKey, zones: g.zones.map(z => ({ ...z, name })) }
      : g));
    setLocalEdits(prev => {
      const next = { ...prev };
      ids.forEach(id => { next[id] = { ...(next[id] || {}), name }; });
      return next;
    });
  }

  // 시작일 변경 — 측정주기(달력 드래그 등으로 옮긴 회차별 수동 이동)는 예전 시작일 기준이라
  // 그대로 두면 새 시작일과 어긋난다. 월별모니터링 화면의 시작일 변경과 같은 규칙으로
  // 여기서도 override를 함께 초기화해 관리 창의 일정이 새 시작일에 맞춰 다시 계산되게 한다.
  function editZoneStart(zoneId, dateStr) {
    setLocalEdits(prev => ({
      ...prev,
      [zoneId]: { ...(prev[zoneId] || {}), schedule_start: dateStr || null, schedule_overrides: {} }
    }));
  }

  // 시작 회차 변경 — 저장 시 이 회차부터 다시 배치되도록 기존 수동 이동(override)은 초기화한다.
  function editStartNum(zoneId, num) {
    setLocalEdits(prev => ({
      ...prev,
      [zoneId]: { ...(prev[zoneId] || {}), start_num: num, schedule_overrides: {} }
    }));
  }

  // 분류 변경 — 그룹 내 모든 등급(zone)에 일괄 적용
  function editGroupCategory(groupKey, newCat) {
    const grp = modalGroups.find(g => g.key === groupKey);
    const ids = grp?.zones.map(z => z.id) || [];
    setModalGroups(prev => prev.map(g =>
      g.key === groupKey
        ? { ...g, category: newCat, zones: g.zones.map(z => ({ ...z, category: newCat })) }
        : g
    ));
    setLocalEdits(prev => {
      const next = { ...prev };
      ids.forEach(id => { next[id] = { ...(next[id] || {}), category: newCat }; });
      return next;
    });
  }

  // 후속 등급 cascade: 시작일 기준으로 P2→P3→유지관리 시작일 자동 계산,
  // 없는 후속 등급은 자동 생성(포인트·청정등급 상속). handleDateBlur/구역추가 공용.
  async function cascadeFollowingGrades(zone) {
    if (!PROGRESSION.includes(zone.grade) || !zone.schedule_start) return;
    try {
      const startYear = new Date(zone.schedule_start).getFullYear();
      const holidayMap = buildHolidayMap(holidayDefs, startYear, startYear + 4);
      const allZones = modalGroups.flatMap(g => g.zones.map(z => ({ ...z, ...(localEdits[z.id] || {}) })));
      if (!allZones.some(z => z.id === zone.id)) allZones.push(zone);
      const cascadeResult = computeCascadeSchedules(zone, allZones, holidayMap);
      if (!cascadeResult || cascadeResult.length === 0) return;

      const newEdits = { ...localEdits };
      const createdZones = [];
      for (const { zoneData: zd } of cascadeResult) {
        if (zd.id) {
          if (zd.id !== zone.id) newEdits[zd.id] = { ...(newEdits[zd.id] || {}), schedule_start: zd.schedule_start, schedule_overrides: {} };
        } else {
          try { createdZones.push(await upsertZone({ ...zd, sort_order: zone.sort_order ?? modalGroups.length * 1000 })); } catch { /* ignore */ }
        }
      }
      setLocalEdits(newEdits);
      const groupKey = `${zone.category}|||${zone.name}`;
      setModalGroups(prev => prev.map(g => {
        let zones = g.zones.map(z => {
          const hit = cascadeResult.find(({ zoneData: zd }) => zd.id === z.id);
          return hit ? { ...z, ...hit.zoneData } : z;
        });
        if (g.key === groupKey && createdZones.length) {
          const ids = new Set(zones.map(z => z.id));
          zones = [...zones, ...createdZones.filter(cz => !ids.has(cz.id))]
            .sort((a, b) => (GRADE_PRIORITY[b.grade] || 0) - (GRADE_PRIORITY[a.grade] || 0));
        }
        return { ...g, zones };
      }));
      if (createdZones.length) window.electronAPI?.notifyDataChanged?.();
    } catch (err) {
      console.warn('cascade error:', err);
    }
  }

  function handleDateBlur(zone) {
    const dateStr = getZoneValue(zone, 'schedule_start');
    if (!dateStr) return;
    cascadeFollowingGrades({ ...zone, ...(localEdits[zone.id] || {}), schedule_start: dateStr });
  }

  // ─── 구역 추가 ──────────────────────────────────────────────
  async function handleAddZone() {
    const name = addZoneName.trim();
    if (!name) return;
    try {
      let schedule_start;
      if (addZoneStartMode === 'direct') {
        schedule_start = addZoneStartDate || undefined;
      } else {
        schedule_start = reverseCalcStartDate(addZoneCategory, addZoneGrade, addZoneCurrentCount) || undefined;
      }
      const startNum = Math.max(1, parseInt(addZoneStartNum) || 1);
      const combined = isCombinedCat(addZoneCategory);
      const num = v => parseInt(v) || 0;
      const newZone = {
        name,
        category: addZoneCategory,
        grade: addZoneGrade,
        clean_grade: addZoneCleanGrade,
        sort_order: modalGroups.length * 1000,
        points_float: num(addZonePts.float),
        points_fall: combined ? 0 : num(addZonePts.fall),
        points_surface: combined ? 0 : num(addZonePts.surface),
        points_particle: combined ? 0 : num(addZonePts.particle),
        ...(schedule_start ? { schedule_start } : {}),
        ...(startNum > 1 ? { start_num: startNum } : {}),
      };
      const saved = await upsertZone(newZone);
      const key = `${saved.category}|||${saved.name}`;
      // 기존 그룹에 추가하거나 새 그룹 생성
      setModalGroups(prev => {
        const existing = prev.find(g => g.key === key);
        if (existing) {
          return prev.map(g => g.key === key
            ? { ...g, zones: [...g.zones, saved].sort((a, b) => (GRADE_PRIORITY[b.grade] || 0) - (GRADE_PRIORITY[a.grade] || 0)) }
            : g
          );
        }
        return [{ name: saved.name, category: saved.category, key, zones: [saved] }, ...prev];
      });
      // 시작일이 있으면 뒤 등급 자동 생성 (cascade)
      if (saved.schedule_start) await cascadeFollowingGrades(saved);
      setAddZoneName('');
      setAddZoneGrade('P1');
      setAddZoneCleanGrade('A');
      setAddZoneStartDate('');
      setAddZoneCurrentCount(1);
      setAddZoneStartNum(1);
      setAddZoneStartMode('direct');
      setAddZonePts({ float: '', fall: '', surface: '', particle: '' });
      setShowAddZone(false);
    } catch (e) {
      setError('구역 추가 실패: ' + e.message);
    }
  }

  // ─── 마감 ───────────────────────────────────────────────────
  // 구역명(그룹) 단위로 마감한다: 마감일까지의 지나간 측정은 그대로 남기고(달력·간트·구역별 현황 모두),
  // 그 뒤의 앞으로 일정은 만들지 않는다(zone.closed_at — calcMeasurements가 처리). 마감한 구역은 이 목록에서
  // 빠져 "마감 기록" 탭에 남고, 거기서 다시 열거나 완전히 지울 수 있다.
  // 삭제한 구역 되살리기 창: { loading, error, list: [...], sel: Set, busy }
  const [revive, setRevive] = useState(null);
  async function openRevive() {
    setRevive({ loading: true, list: [], sel: new Set() });
    try {
      const r = await scanDeletedZones({ maxRevisions: 30 });
      if (!r?.ok) { setRevive({ loading: false, error: r?.error || '찾지 못했습니다', list: [], sel: new Set() }); return; }
      const list = (r.candidates || []).filter(c => (scope === 'water' ? isWaterCat(c.category) : scope === 'monitoring' ? !isWaterCat(c.category) : true));
      setRevive({ loading: false, list, revisions: r.revisions, sel: new Set() });
    } catch (e) { setRevive({ loading: false, error: e.message, list: [], sel: new Set() }); }
  }
  async function doRevive() {
    if (!revive?.sel?.size) return;
    setRevive(v => ({ ...v, busy: true }));
    try {
      const r = await restoreDeletedZones([...revive.sel]);
      if (!r?.ok) { setRevive(v => ({ ...v, busy: false, error: r?.error || '되살리지 못했습니다' })); return; }
      const restored = r.restored || [];
      const closed = restored.filter(z => z.closed_at), open = restored.filter(z => !z.closed_at);
      if (closed.length) setClosedGroups(prev => buildOrderedGroups([...prev.flatMap(g => g.zones), ...closed]));
      if (open.length) setModalGroups(prev => {
        const next = prev.map(g => ({ ...g, zones: [...g.zones] }));
        buildOrderedGroups(open).forEach(ng => {
          const i = next.findIndex(g => g.key === ng.key);
          if (i >= 0) next[i].zones.push(...ng.zones.map(z => ({ ...z }))); else next.push({ ...ng, zones: ng.zones.map(z => ({ ...z })) });
        });
        return next;
      });
      notifyChanged();
      setRevive(null);
    } catch (e) { setRevive(v => ({ ...v, busy: false, error: e.message })); }
  }
  function notifyChanged() { try { window.electronAPI?.notifyDataChanged?.(); } catch { /* ignore */ } }
  function openCloseDialog(group) {
    const t = new Date();
    const today = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
    setCloseDlg({ group, date: today, note: '' });
  }
  // 마감일 기준으로 지나간(보존) 회차와 앞으로(삭제) 회차 수
  function closeCounts(group, date) {
    let keep = 0, drop = 0;
    group.zones.forEach(zone => {
      const z = { ...zone, ...(localEdits[zone.id] || {}) };
      if (!z.schedule_start) return;
      let all = [];
      try { all = calcMeasurements({ ...z, closed_at: undefined }, statHolidayMap); } catch { /* ignore */ }
      all.forEach(m => { if (fmtDate(m.date) <= date) keep++; else drop++; });
    });
    return { keep, drop };
  }
  async function doClose() {
    if (!closeDlg?.date) return;
    const { group, date, note } = closeDlg;
    setClosedBusy(true);
    try {
      const now = new Date().toISOString();
      const saved = [];
      for (const zone of group.zones) {
        saved.push(await upsertZone({ ...zone, ...(localEdits[zone.id] || {}), closed_at: date, closed_note: note.trim(), closed_on: now }));
      }
      setModalGroups(prev => prev.filter(g => g.key !== group.key));
      // 같은 구역(분류+이름)의 마감 기록이 이미 있으면 그 카드에 합친다 — 따로 추가하면 같은 카드가 두 개 생기고,
      // 그중 하나를 '기록 삭제'하면 화면에서는 둘 다 사라지는 문제가 있었다
      setClosedGroups(prev => {
        const i = prev.findIndex(g => g.key === group.key);
        if (i < 0) return [...prev, { ...group, zones: saved }];
        return prev.map((g, j) => (j === i ? { ...g, zones: [...g.zones.filter(z => !saved.some(x => x.id === z.id)), ...saved] } : g));
      });
      setLocalEdits(prev => { const next = { ...prev }; group.zones.forEach(z => { delete next[z.id]; }); return next; });
      setModalSelectedIdx(null);
      setCloseDlg(null);
      notifyChanged();
    } catch (e) {
      setError('마감 실패: ' + e.message);
    }
    setClosedBusy(false);
  }
  async function doRestore(group) {
    setClosedBusy(true);
    try {
      const saved = [];
      for (const zone of group.zones) {
        const { closed_at, closed_note, closed_on, ...rest } = zone; // eslint-disable-line no-unused-vars
        // closed_at: null을 명시해야 저장 쪽에서 마감을 푼다(없이 보내면 기존 마감을 지킨다)
        const r = await upsertZone({ ...rest, closed_at: null, closed_note: null, closed_on: null });
        const { closed_at: _a, closed_note: _b, closed_on: _c, ...clean } = r || rest; // eslint-disable-line no-unused-vars
        saved.push(clean);
      }
      setClosedGroups(prev => prev.filter(g => g.key !== group.key));
      setModalGroups(prev => [...prev, { ...group, zones: saved }]);
      notifyChanged();
    } catch (e) {
      setError('마감 취소 실패: ' + e.message);
    }
    setClosedBusy(false);
  }
  async function doDeleteClosed(group) {
    setClosedBusy(true);
    try {
      for (const zone of group.zones) await deleteZone(zone.id);
      setClosedGroups(prev => prev.filter(g => g.key !== group.key));
      notifyChanged();
    } catch (e) {
      setError('삭제 실패: ' + e.message);
    }
    setClosedBusy(false);
  }

  // ─── 구역(등급) 삭제 ────────────────────────────────────────
  async function handleDeleteZoneGrade(groupKey, zoneId) {
    try {
      await deleteZone(zoneId);
      setModalGroups(prev => {
        return prev
          .map(g => {
            if (g.key !== groupKey) return g;
            const newZones = g.zones.filter(z => z.id !== zoneId);
            return newZones.length === 0 ? null : { ...g, zones: newZones };
          })
          .filter(Boolean);
      });
      setLocalEdits(prev => {
        const next = { ...prev };
        delete next[zoneId];
        return next;
      });
    } catch (e) {
      setError('삭제 실패: ' + e.message);
    }
  }

  // 그룹에 등급(P1/P2/P3/유지관리/OQ/PQ) 추가 — 삭제했던 등급 다시 추가 가능
  async function handleAddGrade(group, grade) {
    try {
      const base = group.zones[0] || {};
      const newZone = {
        name: group.name, category: group.category, grade,
        clean_grade: base.clean_grade || '',
        points_float: base.points_float || 0, points_fall: base.points_fall || 0,
        points_surface: base.points_surface || 0, points_particle: base.points_particle || 0,
        sort_order: base.sort_order ?? (modalGroups.length * 1000),
      };
      const saved = await upsertZone(newZone);
      setModalGroups(prev => prev.map(g => g.key === group.key
        ? { ...g, zones: [...g.zones, saved].sort((a, b) => (GRADE_PRIORITY[b.grade] || 0) - (GRADE_PRIORITY[a.grade] || 0)) }
        : g));
    } catch (e) {
      setError('등급 추가 실패: ' + e.message);
    }
  }

  // ─── 저장 ──────────────────────────────────────────────────
  async function saveOrderModal() {
    setSaving(true);
    try {
      const zoneUpdates = [];
      modalGroups.forEach((g, gi) => {
        g.zones.forEach((z, zi) => {
          const edits = localEdits[z.id] || {};
          zoneUpdates.push({ ...z, ...edits, sort_order: gi * 1000 + zi });
        });
      });
      for (const u of zoneUpdates) await upsertZone(u);
      for (const g of modalNamedGroups) await upsertGroup(g);
      // updatedZones: 원본 zones를 기준으로 합침
      const updatedZones = zones
        .map(z => zoneUpdates.find(u => u.id === z.id) || z)
        .concat(zoneUpdates.filter(u => !zones.find(z => z.id === u.id)));
      // 이 창에서 다루지 않은 폴더(다른 범위)는 그대로 두고 합쳐서 돌려준다
      const updatedGroups = groups.map(g => modalNamedGroups.find(m => m.id === g.id) || g).concat(modalNamedGroups.filter(m => !groups.find(g => g.id === m.id)));
      onSaved?.(updatedZones, updatedGroups);
      // 저장만 하고 창은 닫지 않는다 — 저장한 값을 화면 기준으로 삼고 '저장했습니다'를 잠깐 보여준다
      setModalGroups(prev => prev.map((g, gi) => ({ ...g, zones: g.zones.map((z, zi) => ({ ...z, ...(localEdits[z.id] || {}), sort_order: gi * 1000 + zi })) })));
      setLocalEdits({});
      setSavedNote(true);
      setTimeout(() => setSavedNote(false), 2000);
    } catch (e) {
      setError('저장 실패: ' + e.message);
    }
    setSaving(false);
  }

  // ─── 창 이동 / 크기 조절 ─────────────────────────────────────
  function startDrag(e) {
    if (e.button !== 0) return;
    dragOffset.current = { x: e.clientX - pos.x, y: e.clientY - pos.y };
    const onMove = ev => {
      if (!dragOffset.current) return;
      setPos({ x: ev.clientX - dragOffset.current.x, y: ev.clientY - dragOffset.current.y });
    };
    const onUp = () => {
      dragOffset.current = null;
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    e.preventDefault();
  }

  function startResize(e) {
    e.preventDefault(); e.stopPropagation();
    const startX = e.clientX, startY = e.clientY;
    const startW = size.w, startH = size.h;
    const onMove = ev => setSize({ w: Math.max(700, startW + ev.clientX - startX), h: Math.max(400, startH + ev.clientY - startY) });
    const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  // ─── 측정주기 설정 ──────────────────────────────────────────
  function applyCycleConfig(nextCfg) {
    setScheduleConfig(nextCfg);
    setCycleConfig(nextCfg);
    saveScheduleConfig(nextCfg);
  }

  function editCyclePhase(cat, grade, idx, field, value) {
    const next = JSON.parse(JSON.stringify(cycleConfig));
    if (!next[cat]?.[grade]?.[idx]) return;
    const phase = next[cat][grade][idx];
    // 구형 데이터 호환: 기간 정보 없으면 보강
    if (phase.durationValue == null) {
      phase.unit = phase.unit || 'week';
      phase.interval = phase.interval ?? 1;
      phase.durationUnit = phase.unit;
      phase.durationValue = (phase.count || 1) * phase.interval;
    }
    if (field === 'count') {
      // 횟수 수동 입력 → 기간을 횟수×간격으로 맞춰 일관성 유지
      const c = Math.max(1, parseInt(value) || 1);
      phase.count = c;
      phase.durationUnit = phase.unit;
      phase.durationValue = c * phase.interval;
      applyCycleConfig(next);
      return;
    }
    if (field === 'durationValue') {
      phase.durationValue = Math.max(1, parseInt(value) || 1);
    } else if (field === 'durationUnit') {
      phase.durationUnit = value;
    } else if (field === 'unit') {
      phase.unit = value;
    } else if (field === 'interval') {
      phase.interval = Math.max(1, parseInt(value) || 1);
    }
    // 횟수 자동 계산
    phase.count = computePhaseCount(phase.durationValue, phase.durationUnit, phase.interval, phase.unit);
    applyCycleConfig(next);
  }

  function addCyclePhase(cat, grade) {
    const next = JSON.parse(JSON.stringify(cycleConfig));
    if (!next[cat]) next[cat] = {};
    if (!next[cat][grade]) next[cat][grade] = [];
    next[cat][grade].push({ durationValue: 4, durationUnit: 'week', unit: 'week', interval: 1, count: 4 });
    applyCycleConfig(next);
  }

  function removeCyclePhase(cat, grade, idx) {
    const next = JSON.parse(JSON.stringify(cycleConfig));
    next[cat][grade].splice(idx, 1);
    applyCycleConfig(next);
  }

  function resetCycleCategory(cat) {
    const next = JSON.parse(JSON.stringify(cycleConfig));
    const major = next[cat]?.__major;
    if (DEFAULT_SCHEDULE_SPECS[cat]) {
      next[cat] = JSON.parse(JSON.stringify(DEFAULT_SCHEDULE_SPECS[cat]));
    } else {
      next[cat] = {}; CYCLE_GRADES.forEach(g => { next[cat][g] = []; });
    }
    if (major) next[cat].__major = major;
    applyCycleConfig(next);
  }

  // 선택된 대분류 아래에 소분류(자체 측정주기를 갖는 분류)를 추가
  function addSubCategory(major) {
    const name = newCatName.trim();
    if (!name || cycleConfig[name]) return;
    const next = JSON.parse(JSON.stringify(cycleConfig));
    next[name] = { __major: major };
    CYCLE_GRADES.forEach(g => { next[name][g] = []; });
    applyCycleConfig(next);
    setCycleCatTab(name);
    setNewCatName('');
  }

  function removeCycleCategory(cat) {
    if (MAJOR_CATS.includes(cat)) return; // 대분류(4종)는 삭제 불가
    const next = JSON.parse(JSON.stringify(cycleConfig));
    const major = next[cat]?.__major || cycleMajorTab;
    delete next[cat];
    applyCycleConfig(next);
    setCycleCatTab(major);
  }

  // 소분류 이름 변경 — 측정주기 키 rename + 이 분류를 쓰는 구역들의 category 변경(즉시 저장)
  async function renameSubCategory(oldName, newName) {
    const name = newName.trim();
    if (!name || name === oldName || cycleConfig[name] || MAJOR_CATS.includes(oldName)) return;
    const next = JSON.parse(JSON.stringify(cycleConfig));
    next[name] = next[oldName];
    delete next[oldName];
    applyCycleConfig(next);
    // 구역 category 즉시 변경 (설정과 불일치로 orphan 되지 않도록)
    const affected = modalGroups.filter(g => g.category === oldName).flatMap(g => g.zones);
    for (const z of affected) {
      try { await upsertZone({ ...z, ...(localEdits[z.id] || {}), category: name }); } catch { /* ignore */ }
    }
    setModalGroups(prev => prev.map(g => g.category === oldName
      ? { ...g, category: name, key: `${name}|||${g.name}`, zones: g.zones.map(z => ({ ...z, category: name })) }
      : g));
    setLocalEdits(prev => {
      const nx = { ...prev };
      affected.forEach(z => { nx[z.id] = { ...(nx[z.id] || {}), category: name }; });
      return nx;
    });
    setCycleCatTab(name);
    window.electronAPI?.notifyDataChanged?.();
  }

  // 특정 대분류에 속한 소분류 목록 (레거시: __major 없는 커스텀 분류는 공조로 취급)
  function subCatsOf(major) {
    return Object.keys(cycleConfig).filter(c =>
      !MAJOR_CATS.includes(c) && ((cycleConfig[c]?.__major || '공조') === major)
    );
  }

  // 폴더당 구역 개수
  function folderZoneCount(namedGroup) {
    const ids = new Set(namedGroup.zoneIds || []);
    return modalGroups.filter(g => g.zones.some(z => ids.has(z.id))).length;
  }

  function ungroupedCount() {
    const allGroupedIds = new Set(modalNamedGroups.flatMap(g => g.zoneIds || []));
    return modalGroups.filter(g => g.zones.some(z => !allGroupedIds.has(z.id))).length;
  }

  // 오늘 날짜 기준 활성 zone 찾기
  function getActiveZone(group) {
    const todayStr = new Date().toISOString().slice(0, 10);
    // 시작일이 오늘 이전이면서 가장 최근인 것
    const candidates = group.zones
      .filter(z => z.schedule_start && z.schedule_start <= todayStr)
      .sort((a, b) => b.schedule_start.localeCompare(a.schedule_start));
    return candidates[0] || group.zones[0];
  }

  // ─── 컬럼 순서/너비 ─────────────────────────────────────────
  useEffect(() => { try { localStorage.setItem('em-ogm-col-order', JSON.stringify(colOrder)); } catch { /* ignore */ } }, [colOrder]);
  useEffect(() => { try { localStorage.setItem('em-ogm-col-widths', JSON.stringify(colWidths)); } catch { /* ignore */ } }, [colWidths]);
  useEffect(() => { try { localStorage.setItem('em-ogm-pos', JSON.stringify(pos)); } catch { /* ignore */ } }, [pos]);
  useEffect(() => { try { localStorage.setItem('em-ogm-size', JSON.stringify(size)); } catch { /* ignore */ } }, [size]);

  function colWidth(key) { return colWidths[key] ?? COL_DEFS[key].width; }

  function startColResize(e, key) {
    e.preventDefault(); e.stopPropagation();
    const startX = e.clientX;
    const startW = colWidth(key) || 60;
    const onMove = ev => {
      const w = Math.max(28, startW + ev.clientX - startX);
      setColWidths(prev => ({ ...prev, [key]: w }));
    };
    const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  function reorderCol(fromKey, toKey) {
    if (!fromKey || fromKey === toKey) return;
    setColOrder(prev => {
      const arr = prev.filter(k => k !== fromKey);
      const ti = arr.indexOf(toKey);
      if (ti < 0) return prev;
      arr.splice(ti, 0, fromKey);
      return arr;
    });
  }

  // 측정 진행 통계
  const todayMid = useMemo(() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }, []);
  const statHolidayMap = useMemo(() => {
    const y = todayMid.getFullYear();
    try { return buildHolidayMap(holidayDefs, y - 2, y + 5); } catch { return {}; }
  }, [holidayDefs, todayMid]);

  function zoneStats(zone) {
    const z = { ...zone, ...(localEdits[zone.id] || {}) };
    if (!z.schedule_start) return { status: null, done: 0, total: 0, endDate: null, dday: null };
    let ms = [];
    try { ms = calcMeasurements(z, statHolidayMap); } catch { /* ignore */ }
    // 시작회차 반영: 총 횟수는 전체 스펙 기준, 완료 수는 (시작회차-1)개를
    // 이미 완료한 것으로 보고 이후 배치분 중 오늘까지 지난 것을 더한다.
    // 예) 시작회차 5, 총 10회 → 시작 시점 5/10로 기록.
    const startNum = Math.max(1, parseInt(z.start_num) || 1);
    const total = totalCount(z) || (ms.filter(m => m.num >= startNum).length + startNum - 1);
    const done = (startNum - 1) + ms.filter(m => m.num >= startNum && m.date <= todayMid).length;
    let endDate = null;
    try { endDate = calcEndDate(z, statHolidayMap); } catch { /* ignore */ }
    const startDate = new Date(z.schedule_start + 'T00:00:00');
    let status;
    if (z.closed_at) status = '마감';
    else if (todayMid < startDate) status = '예정';
    else if (total > 0 && done >= total) status = '완료';
    else status = '진행중';
    const dday = endDate ? Math.ceil((endDate - todayMid) / 86400000) : null;
    return { status, done, total, endDate, dday };
  }

  // ─── 트리 보기 ── 환경모니터링(용수모니터링) › 폴더(일정그룹) › 구역(등급별 한 줄). 마감한 구역은 같은 폴더에 '사용중지'로 회색 표시.
  //  폴더 머리를 누르면 접기/펼치기, 구역 줄을 폴더로 끌어 놓으면 그 폴더로 옮김, 구역명 더블클릭으로 이름 수정, 우클릭은 표와 같은 메뉴.
  function renderTree() {
    const folderOf = {};
    modalNamedGroups.forEach(f => (f.zoneIds || []).forEach(id => { if (folderOf[String(id)] == null) folderOf[String(id)] = String(f.id); }));
    const gradeRank = (g) => { const i = GRADES.indexOf(g); return i < 0 ? 99 : i; };
    // 같은 구역(구역명 묶음)은 한 줄 — ▶를 누르면 그 구역의 P1·P2·P3·유지관리 일정이 펼쳐진다(표 보기와 같은 방식)
    const lines = {}; // folderId → [{ group, closed }]
    const push = (group, closed) => {
      const zs = [...group.zones].sort((a, b) => gradeRank(a.grade) - gradeRank(b.grade));
      const inFolder = zs.map(z => folderOf[String(z.id)]).find(v => v != null);
      (lines[inFolder ?? '__none__'] || (lines[inFolder ?? '__none__'] = [])).push({ group, closed, zs });
    };
    modalGroups.forEach(group => push(group, false));
    if (!treeHideClosed) closedGroups.forEach(group => push(group, true));
    const folders = [...modalNamedGroups.map(f => ({ id: String(f.id), name: f.name })), { id: '__none__', name: '미분류' }]
      .filter(f => f.id !== '__none__' || (lines.__none__ || []).length);
    const toggle = (id) => setTreeCollapsed(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
    const onDropFolder = (e, fid) => {
      e.preventDefault(); setTreeDragOver(null);
      const key = e.dataTransfer.getData('treeGroupKey');
      const realIdx = modalGroups.findIndex(g => g.key === key);
      if (realIdx >= 0) modalAssignGroup(realIdx, fid === '__none__' ? '' : fid);
    };
    const rootName = scope === 'water' ? '용수모니터링' : '환경모니터링';
    const allOpen = folders.every(f => !treeCollapsed.has(f.id));
    return (
      <div className="flex-1 overflow-auto bg-white text-xs select-none">
        <div className="sticky top-0 z-10 flex items-center bg-gray-100 border-b border-gray-300 font-semibold text-gray-600" style={{ height: 28 }}>
          <div className="flex-1 min-w-0 px-3 flex items-center gap-2">구역
            <button type="button" onClick={() => setTreeCollapsed(allOpen ? new Set(folders.map(f => f.id)) : new Set())} className="text-[10px] font-normal text-blue-600 hover:underline">{allOpen ? '모두 접기' : '모두 펼치기'}</button>
          </div>
          <div className="w-[46%] shrink-0 px-3 border-l border-gray-300">등급 · 기간 · 진행</div>
        </div>
        <div className="flex items-center gap-1.5 px-2 border-b border-gray-100" style={{ height: 24 }}>
          <span className="text-gray-400">⊟</span><span>📂</span><span className="font-semibold text-gray-800">{rootName}</span>
        </div>
        {folders.map(f => {
          const open = !treeCollapsed.has(f.id);
          const list = lines[f.id] || [];
          return (
            <div key={f.id}>
              <div onClick={() => toggle(f.id)} onDragOver={e => { e.preventDefault(); setTreeDragOver(f.id); }} onDragLeave={() => setTreeDragOver(null)} onDrop={e => onDropFolder(e, f.id)}
                className={`flex items-center gap-1.5 border-b border-gray-100 cursor-pointer ${treeDragOver === f.id ? 'bg-blue-100 ring-1 ring-inset ring-blue-400' : 'hover:bg-gray-50'}`} style={{ height: 24, paddingLeft: 22 }}
                title="눌러서 접기/펼치기 · 구역을 끌어 놓으면 이 폴더로 옮깁니다">
                <span className="text-gray-400 w-3 text-center">{open ? '⊟' : '⊞'}</span><span>{open ? '📂' : '📁'}</span>
                <span className={`font-semibold ${f.id === '__none__' ? 'text-gray-400' : 'text-gray-800'}`}>{f.name}</span>
                <span className="text-[10px] text-gray-400">{list.filter(l => !l.closed).length}{list.some(l => l.closed) ? ` · 사용중지 ${list.filter(l => l.closed).length}` : ''}</span>
              </div>
              {open && list.map(({ group, closed, zs }) => {
                const rowKey = `${closed ? 'c' : 'o'}${group.key}`;
                const expanded = treeOpenRows.has(rowKey);
                const main = closed ? zs[zs.length - 1] : getActiveZone(group);
                const st = zoneStats(main);
                const selRow = !closed && treeSelKey === group.key;
                const editing = !closed && editingGroupKey === group.key;
                const startOf = (z) => (closed ? z.schedule_start : getZoneValue(z, 'schedule_start'));
                const statusText = (z, s2) => (closed ? `마감 ${z.closed_at || ''}` : `${s2.status || ''} ${s2.total ? `${s2.done}/${s2.total}` : ''}`);
                return (
                  <div key={rowKey}>
                    <div draggable={!closed && !editing}
                      onDragStart={e => { e.dataTransfer.setData('treeGroupKey', group.key); e.dataTransfer.effectAllowed = 'move'; }}
                      onClick={() => { if (closed) return; setTreeSelKey(group.key); setFolderFilter(null); setModalSelectedIdx(modalGroups.findIndex(g => g.key === group.key)); }}
                      onContextMenu={e => { if (closed) return; e.preventDefault(); setContextMenu({ x: e.clientX, y: e.clientY, groupIdx: modalGroups.findIndex(g => g.key === group.key) }); }}
                      className={`flex items-center border-b border-gray-50 ${closed ? 'text-gray-400' : selRow ? 'bg-blue-600 text-white' : 'text-gray-800 hover:bg-blue-50 cursor-pointer'}`} style={{ height: 24 }}>
                      <div className="flex-1 min-w-0 flex items-center gap-1.5" style={{ paddingLeft: 44 }}>
                        <span className={`shrink-0 w-3 border-t border-dotted ${selRow ? 'border-blue-200' : 'border-gray-400'}`} />
                        <button type="button" onClick={e => { e.stopPropagation(); setTreeOpenRows(prev => { const n = new Set(prev); if (n.has(rowKey)) n.delete(rowKey); else n.add(rowKey); return n; }); }}
                          title={expanded ? '접기' : `등급별 일정 보기 (${zs.length}개)`}
                          className={`shrink-0 text-[10px] w-3 transition-transform ${expanded ? 'rotate-90' : ''} ${selRow ? 'text-blue-200' : 'text-gray-400'}`}>▶</button>
                        <span className="shrink-0">📄</span>
                        {editing ? (
                          <input autoFocus value={editingGroupName} onChange={e => setEditingGroupName(e.target.value)} onClick={e => e.stopPropagation()}
                            onKeyDown={e => { if (e.key === 'Enter') renameGroup(group.key, editingGroupName); if (e.key === 'Escape') setEditingGroupKey(null); }}
                            onBlur={() => renameGroup(group.key, editingGroupName)}
                            className="flex-1 min-w-0 text-xs border border-blue-400 rounded px-1 py-0.5 text-gray-800 bg-white focus:outline-none" />
                        ) : (
                          <span className="truncate" title={closed ? '마감(사용중지)된 구역 — 마감 기록 탭에서 되살릴 수 있습니다' : '더블클릭: 이름 수정 · 끌어서 다른 폴더로 · 우클릭: 그룹 배정'}
                            onDoubleClick={e => { if (closed) return; e.stopPropagation(); setEditingGroupKey(group.key); setEditingGroupName(group.name); }}>{group.name}</span>
                        )}
                        {closed && <span className="shrink-0 text-[9px] px-1 rounded bg-gray-200 text-gray-500">사용중지</span>}
                        {zs.length > 1 && <span className={`shrink-0 text-[9px] ${selRow ? 'text-blue-200' : 'text-gray-400'}`}>{zs.map(z => z.grade).join('·')}</span>}
                      </div>
                      <div className={`w-[46%] shrink-0 px-3 h-full flex items-center gap-2 border-l truncate ${selRow ? 'border-blue-400' : 'border-gray-100'}`}>
                        <span className={`shrink-0 text-[10px] font-semibold px-1 rounded ${selRow ? 'bg-blue-500 text-white' : closed ? 'bg-gray-100 text-gray-400' : 'bg-gray-100 text-gray-700'}`}>{main?.grade || '—'}</span>
                        <span className="truncate tabular-nums">{startOf(main) || '시작일 없음'}{st.endDate ? ` ~ ${fmtDate(st.endDate)}` : ''}</span>
                        <span className={`ml-auto shrink-0 tabular-nums ${selRow ? 'text-blue-100' : 'text-gray-400'}`}>{statusText(main, st)}</span>
                      </div>
                    </div>
                    {expanded && zs.map(z => {
                      const s2 = zoneStats(z);
                      const cur = z.id === main?.id;
                      return (
                        <div key={z.id} className={`flex items-center border-b border-gray-50 ${closed ? 'text-gray-400' : 'text-gray-600'} ${cur ? 'bg-blue-50/60' : 'bg-gray-50/40'}`} style={{ height: 22 }}>
                          <div className="flex-1 min-w-0 flex items-center gap-1.5" style={{ paddingLeft: 80 }}>
                            <span className="shrink-0 w-3 border-t border-dotted border-gray-300" />
                            <span className="truncate text-[11px]">{z.grade || '—'} 일정{cur ? ' (현재)' : ''}</span>
                          </div>
                          <div className="w-[46%] shrink-0 px-3 h-full flex items-center gap-2 border-l border-gray-100 truncate text-[11px]">
                            <span className={`shrink-0 text-[10px] font-semibold px-1 rounded ${cur ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-500'}`}>{z.grade || '—'}</span>
                            <span className="truncate tabular-nums">{startOf(z) || '시작일 없음'}{s2.endDate ? ` ~ ${fmtDate(s2.endDate)}` : ''}</span>
                            <span className="ml-auto shrink-0 tabular-nums text-gray-400">{statusText(z, s2)}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    );
  }

  // 헤더 셀 렌더링 (드래그 순서 변경 + 너비 조절)
  // 모든 컬럼을 독립적으로 크기 고정(shrink-0)해, 한 컬럼을 조절할 때 다른(특히
  // 구역명처럼 남는 공간을 채우던) 컬럼이 함께 밀리며 반대쪽 구분선이 움직이는
  // 문제가 없도록 한다. 폭 합이 넘치면 목록 영역이 가로 스크롤된다.
  function renderHeaderCell(key) {
    const def = COL_DEFS[key];
    const isDrop = colDropKey === key && colDragKey && colDragKey !== key;
    return (
      <div
        key={key}
        onDragOver={e => { if (colDragKey) { e.preventDefault(); setColDropKey(key); } }}
        onDragLeave={() => setColDropKey(c => (c === key ? null : c))}
        onDrop={e => { const fk = e.dataTransfer.getData('colDragKey'); if (fk) { e.preventDefault(); reorderCol(fk, key); } setColDragKey(null); setColDropKey(null); }}
        className={`relative flex items-center justify-center text-center border-r border-gray-200 shrink-0 ${isDrop ? 'bg-blue-200' : ''}`}
        style={{ width: colWidth(key) }}
      >
        <span
          draggable
          onDragStart={e => { e.dataTransfer.setData('colDragKey', key); e.dataTransfer.effectAllowed = 'move'; setColDragKey(key); }}
          onDragEnd={() => { setColDragKey(null); setColDropKey(null); }}
          className={`truncate px-1 cursor-move ${colDragKey === key ? 'opacity-40' : ''}`}
          title="드래그하여 컬럼 순서 변경"
        >{def.label}</span>
        <div
          onMouseDown={e => startColResize(e, key)}
          onClick={e => e.stopPropagation()}
          draggable={false}
          onDragStart={e => e.preventDefault()}
          className="absolute top-0 h-full cursor-col-resize hover:bg-blue-400/50"
          style={{ right: 0, width: 6, transform: 'translateX(50%)', zIndex: 2 }}
          title="드래그하여 너비 조절"
        />
      </div>
    );
  }

  return (
    <div className={docked ? 'fixed inset-0 z-[500]' : 'fixed inset-0 z-[500]'} style={{ pointerEvents: docked ? 'auto' : 'none' }}>
      <div
        className={`flex flex-col bg-white overflow-hidden ${docked ? 'w-full h-full' : 'absolute rounded-xl'}`}
        style={docked
          ? { pointerEvents: 'auto' }
          : { left: pos.x, top: pos.y, width: size.w, height: size.h, pointerEvents: 'auto', boxShadow: '0 24px 64px rgba(0,0,0,0.30)', border: '1px solid #e5e7eb' }}
      >
        {/* 헤더 */}
        <div onMouseDown={docked ? undefined : startDrag} className={`flex items-center justify-between px-4 bg-gray-900 text-white shrink-0 ${docked ? '' : 'cursor-move'}`} style={{ height: 46, ...(docked ? { WebkitAppRegion: 'drag' } : {}) }}>
          <div className="flex items-center gap-2" style={docked ? { WebkitAppRegion: 'drag' } : {}}>
            <svg width="16" height="14" viewBox="0 0 16 13" fill="none">
              <rect width="16" height="10" rx="1.5" fill="#fbbf24" y="2.5" />
              <rect width="7" height="2.5" fill="#f59e0b" y="0.5" x="0.5" rx="1" />
            </svg>
            <span className="font-semibold text-sm">{scope === 'water' ? '용수 구역 순서 / 그룹 · 측정주기 관리' : '구역 순서 / 그룹 · 측정주기 관리'}</span>
          </div>
          <button onClick={onClose} className="w-7 h-7 flex items-center justify-center rounded hover:bg-white/20 text-gray-400 hover:text-white text-sm transition-colors" style={docked ? { WebkitAppRegion: 'no-drag' } : {}}>✕</button>
        </div>

        {/* 탭 */}
        <div className="flex items-center gap-1 px-3 pt-2 bg-white border-b border-gray-200 shrink-0">
          {[['order', '🗂 순서 / 그룹'], ['cycle', '⚙ 측정주기 설정'], ['closed', `📁 마감 기록${closedGroups.length ? ` (${closedGroups.length})` : ''}`]].map(([key, label]) => (
            <button key={key} onClick={() => setActiveTab(key)}
              className={`px-3 py-1.5 text-xs font-semibold rounded-t-lg border-b-2 transition-colors ${activeTab === key ? 'border-blue-600 text-blue-600 bg-blue-50/50' : 'border-transparent text-gray-400 hover:text-gray-600'}`}
            >{label}</button>
          ))}
        </div>

        {activeTab === 'order' ? (
          <>
            {/* 도구 모음 */}
            <div className="flex items-center gap-1 px-3 py-2 bg-white border-b border-gray-200 shrink-0 flex-wrap">
              {[
                { dir: 'top',    label: '맨위로',   icon: '⏫', dis: modalSelectedIdx === null || modalSelectedIdx === 0 },
                { dir: 'up10',   label: '10위',     icon: '▲▲', dis: modalSelectedIdx === null || modalSelectedIdx === 0 },
                { dir: 'up1',    label: '위로',     icon: '▲',  dis: modalSelectedIdx === null || modalSelectedIdx === 0 },
                { dir: 'down1',  label: '아래로',   icon: '▼',  dis: modalSelectedIdx === null || modalSelectedIdx >= filteredGroups.length - 1 },
                { dir: 'down10', label: '10아래',   icon: '▼▼', dis: modalSelectedIdx === null || modalSelectedIdx >= filteredGroups.length - 1 },
                { dir: 'bottom', label: '맨아래로', icon: '⏬', dis: modalSelectedIdx === null || modalSelectedIdx >= filteredGroups.length - 1 },
              ].map(btn => (
                <button key={btn.dir} onClick={() => moveModalSelected(btn.dir)} disabled={btn.dis}
                  className={`flex items-center gap-1 px-2 py-1 text-xs rounded border font-medium transition-colors ${btn.dis ? 'border-transparent text-gray-300 cursor-default' : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 hover:border-gray-400 shadow-sm'}`}
                  title={btn.label}
                >
                  <span className="text-[10px]">{btn.icon}</span>
                  <span className="hidden sm:inline">{btn.label}</span>
                </button>
              ))}
              <div className="w-px h-5 bg-gray-200 mx-1" />
              <button
                onClick={() => setShowAddZone(v => !v)}
                className="flex items-center gap-1 px-2 py-1 text-xs rounded border border-blue-300 bg-blue-50 text-blue-700 hover:bg-blue-100 font-medium"
              >
                <span>+</span><span>구역 추가</span>
              </button>
              <button type="button" onClick={scanDoneRestore}
                title="시작일 등을 바꿔 이미 완료한 회차의 날짜까지 바뀐 경우 — 공유 기록에서 완료한 그 시점의 날짜를 찾아 그 날로 되돌리고 고정합니다"
                className="ml-1 flex items-center gap-1 px-2 py-1 text-xs rounded border border-amber-300 bg-amber-50 text-amber-700 hover:bg-amber-100 font-medium">↩ 완료 일정 되돌리기</button>
              <button type="button" onClick={scanSchedHistory}
                title="공유 기록에서 구역마다 바뀌기 전 일정(시작일·시작 회차 등)을 찾아 보여 주고, 고른 일정으로 되돌립니다"
                className="ml-1 flex items-center gap-1 px-2 py-1 text-xs rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 font-medium">🕘 일정 변경 기록</button>
              <div className="w-px h-5 bg-gray-200 mx-1" />
              <div className="inline-flex rounded border border-gray-300 overflow-hidden text-xs font-medium">
                {[['tree', '🌲 트리'], ['table', '☰ 표']].map(([k, l]) => (
                  <button key={k} type="button" onClick={() => changeOgmView(k)}
                    className={`px-2 py-1 ${ogmView === k ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>{l}</button>
                ))}
              </div>
              {ogmView === 'tree' && (
                <label className="flex items-center gap-1 text-xs text-gray-500 ml-1">
                  <input type="checkbox" checked={treeHideClosed} onChange={e => setTreeHideClosed(e.target.checked)} />사용중지 숨기기
                </label>
              )}
              <div className="w-px h-5 bg-gray-200 mx-1" />
              <span className="text-xs text-gray-400">
                {modalSelectedIdx !== null ? `${modalSelectedIdx + 1} / ${filteredGroups.length}` : `${filteredGroups.length}개`}
              </span>
            </div>

            {/* 구역 추가 인라인 폼 */}
            {showAddZone && (
              <div className="flex flex-col gap-1.5 px-3 py-2 bg-blue-50 border-b border-blue-200 shrink-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <input
                    autoFocus
                    className="text-xs border border-gray-300 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-500 w-36"
                    placeholder="구역명"
                    value={addZoneName}
                    onChange={e => setAddZoneName(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') handleAddZone(); if (e.key === 'Escape') setShowAddZone(false); }}
                  />
                  <select value={addZoneCategory} onChange={e => setAddZoneCategory(e.target.value)}
                    className="text-xs border border-gray-300 rounded px-1.5 py-1 bg-white focus:outline-none focus:ring-1 focus:ring-blue-500">
                    {categories.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                  <select value={addZoneGrade} onChange={e => setAddZoneGrade(e.target.value)}
                    className="text-xs border border-gray-300 rounded px-1.5 py-1 bg-white focus:outline-none focus:ring-1 focus:ring-blue-500">
                    {GRADES.map(g => <option key={g} value={g}>{g}</option>)}
                  </select>
                  <select value={addZoneCleanGrade} onChange={e => setAddZoneCleanGrade(e.target.value)}
                    className="text-xs border border-gray-300 rounded px-1.5 py-1 bg-white focus:outline-none focus:ring-1 focus:ring-blue-500">
                    {CLEAN_GRADES.map(g => <option key={g} value={g}>청정{g}</option>)}
                  </select>
                </div>
                {/* 측정포인트 수 */}
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs text-gray-500">측정포인트</span>
                  {isCombinedCat(addZoneCategory) ? (
                    <label className="flex items-center gap-1 text-xs text-gray-500">통합
                      <input type="number" min="0" max="999" value={addZonePts.float}
                        onChange={e => setAddZonePts(p => ({ ...p, float: e.target.value }))}
                        className="w-14 text-xs border border-gray-300 rounded px-1.5 py-1 text-center focus:outline-none focus:ring-1 focus:ring-blue-500" />
                    </label>
                  ) : (
                    [['float', '부유균'], ['fall', '낙하균'], ['surface', '표면균'], ['particle', '부유입자']].map(([k, label]) => (
                      <label key={k} className="flex items-center gap-1 text-xs text-gray-500">{label}
                        <input type="number" min="0" max="999" value={addZonePts[k]}
                          onChange={e => setAddZonePts(p => ({ ...p, [k]: e.target.value }))}
                          className="w-12 text-xs border border-gray-300 rounded px-1 py-1 text-center focus:outline-none focus:ring-1 focus:ring-blue-500" />
                      </label>
                    ))
                  )}
                </div>
                {/* 시작일 입력 모드 */}
                <div className="flex items-center gap-2 flex-wrap">
                  <div className="flex rounded border border-gray-300 overflow-hidden text-[10px] shrink-0">
                    <button
                      onClick={() => setAddZoneStartMode('direct')}
                      className={`px-2 py-1 ${addZoneStartMode === 'direct' ? 'bg-blue-600 text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                    >시작일 입력</button>
                    <button
                      onClick={() => setAddZoneStartMode('reverse')}
                      className={`px-2 py-1 ${addZoneStartMode === 'reverse' ? 'bg-blue-600 text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                    >측정횟수 역산</button>
                  </div>
                  {addZoneStartMode === 'direct' ? (
                    <>
                      <input type="date" value={addZoneStartDate} onChange={e => setAddZoneStartDate(e.target.value)}
                        className="text-xs border border-gray-300 rounded px-1.5 py-1 bg-white focus:outline-none focus:ring-1 focus:ring-blue-500" />
                      {(() => {
                        const tot = totalCount({ category: addZoneCategory, grade: addZoneGrade });
                        return (
                          <>
                            <label className="text-xs text-gray-500 shrink-0 ml-1">시작 회차</label>
                            <input type="number" min="1" max={tot || 999} value={addZoneStartNum}
                              onChange={e => setAddZoneStartNum(Math.max(1, Math.min(tot || 999, parseInt(e.target.value) || 1)))}
                              className="w-14 text-xs border border-gray-300 rounded px-1.5 py-1 text-center focus:outline-none focus:ring-1 focus:ring-blue-500" />
                            <span className="text-xs text-gray-400">번째{tot ? ` / 총 ${tot}회` : ''}</span>
                          </>
                        );
                      })()}
                    </>
                  ) : (
                    <>
                      <label className="text-xs text-gray-500 shrink-0">현재 측정 횟수</label>
                      <input type="number" min="1" max="999" value={addZoneCurrentCount}
                        onChange={e => setAddZoneCurrentCount(Math.max(1, parseInt(e.target.value) || 1))}
                        className="w-16 text-xs border border-gray-300 rounded px-1.5 py-1 text-center focus:outline-none focus:ring-1 focus:ring-blue-500" />
                      <span className="text-xs text-gray-400">회 →</span>
                      {(() => {
                        const d = reverseCalcStartDate(addZoneCategory, addZoneGrade, addZoneCurrentCount);
                        return d
                          ? <span className="text-xs font-semibold text-blue-700">시작일: {d}</span>
                          : <span className="text-xs text-gray-400">측정주기 설정 필요</span>;
                      })()}
                    </>
                  )}
                  <div className="flex-1" />
                  <button onClick={handleAddZone} disabled={!addZoneName.trim()}
                    className="text-xs px-2.5 py-1 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-40">추가</button>
                  <button onClick={() => { setShowAddZone(false); setAddZoneName(''); setAddZoneStartDate(''); setAddZoneCurrentCount(1); setAddZoneStartNum(1); setAddZoneStartMode('direct'); setAddZonePts({ float: '', fall: '', surface: '', particle: '' }); }}
                    className="text-xs px-2 py-1 border border-gray-200 rounded text-gray-500 hover:bg-gray-50">취소</button>
                </div>
              </div>
            )}

            {/* 두 패널 */}
            <div className="flex flex-1 min-h-0">
              {/* 왼쪽: 구역 목록 */}
              <div className="flex flex-col flex-1 min-w-0">
                  {/* 목록 (헤더 포함 — sticky로 스크롤바 폭 자동 보정) */}
                {ogmView === 'tree' && renderTree()}
                <div ref={listRef} className={`flex-1 overflow-auto ${ogmView === 'tree' ? 'hidden' : ''}`}>
                {/* sticky 컬럼 헤더 */}
                <div className="sticky top-0 z-20 flex items-stretch bg-gray-100 border-b border-gray-300 text-xs font-semibold text-gray-600 select-none" style={{ height: 30 }}>
                  <div className="shrink-0 flex items-center justify-center text-center text-gray-300 border-r border-gray-200" style={{ width: HANDLE_W }}>≡</div>
                  {colOrder.map(renderHeaderCell)}
                  <div className="shrink-0" style={{ width: ACTION_W }}></div>
                </div>
                  {filteredGroups.map((group, filteredIdx) => {
                    const sel = filteredIdx === modalSelectedIdx;
                    const isDragOver = dropIdx === filteredIdx && dragIdx !== filteredIdx;
                    const isExpanded = expandedRows.has(group.key);
                    const activeZone = getActiveZone(group);
                    const firstZone = group.zones[0];
                    const stats = activeZone ? zoneStats(activeZone) : { status: null, done: 0, total: 0, endDate: null, dday: null };

                    return (
                      <div key={group.key}>
                        {/* 접힌 행 (그룹 요약) */}
                        <div
                          data-modal-row={filteredIdx}
                          onClick={() => setModalSelectedIdx(filteredIdx === modalSelectedIdx ? null : filteredIdx)}
                          onContextMenu={e => {
                            e.preventDefault();
                            setContextMenu({ x: e.clientX, y: e.clientY, groupIdx: getRealIdx(filteredIdx) });
                          }}
                          onDragOver={e => { e.preventDefault(); setDropIdx(filteredIdx); }}
                          onDragLeave={() => setDropIdx(null)}
                          onDrop={e => handleModalDrop(e, filteredIdx)}
                          className={`flex items-center text-xs cursor-pointer select-none transition-colors ${sel ? 'bg-blue-600 text-white' : filteredIdx % 2 === 0 ? 'bg-white hover:bg-blue-50' : 'bg-gray-50/60 hover:bg-blue-50'}`}
                          style={{ height: 28, borderTop: isDragOver ? '2px solid #2563eb' : '1px solid transparent', borderBottom: '1px solid #f3f4f6' }}
                        >
                          {/* 드래그 핸들 */}
                          <div
                            draggable
                            onDragStart={e => { e.dataTransfer.setData('modalDragIdx', String(filteredIdx)); e.dataTransfer.effectAllowed = 'move'; setDragIdx(filteredIdx); }}
                            onDragEnd={() => { setDragIdx(null); setDropIdx(null); }}
                            onClick={e => e.stopPropagation()}
                            className={`flex items-center justify-center cursor-grab shrink-0 text-base h-full ${cellBorder(sel)} ${sel ? 'text-blue-300 hover:text-white' : 'text-gray-300 hover:text-gray-500'}`}
                            style={{ width: 32 }}
                            title="드래그하여 순서 변경"
                          >≡</div>
                          {colOrder.map(key => {
                            const wStyle = { width: colWidth(key) };
                            const base = `flex items-center justify-center text-center h-full shrink-0 ${cellBorder(sel)}`;
                            const dim = sel ? 'text-blue-100' : 'text-gray-400';
                            if (key === 'name') {
                              return (
                                <div key={key} className={`flex items-center gap-1 min-w-0 shrink-0 px-1 h-full ${cellBorder(sel)}`} style={wStyle}>
                                  <button
                                    onClick={e => { e.stopPropagation(); setExpandedRows(prev => { const s = new Set(prev); s.has(group.key) ? s.delete(group.key) : s.add(group.key); return s; }); }}
                                    className={`shrink-0 text-[10px] transition-transform ${isExpanded ? 'rotate-90' : ''} ${sel ? 'text-blue-200' : 'text-gray-400'}`}
                                  >▶</button>
                                  {editingGroupKey === group.key ? (
                                    <input
                                      autoFocus
                                      className="flex-1 min-w-0 text-xs border border-blue-400 rounded px-1 py-0.5 text-gray-800 bg-white focus:outline-none"
                                      value={editingGroupName}
                                      onChange={e => setEditingGroupName(e.target.value)}
                                      onClick={e => e.stopPropagation()}
                                      onKeyDown={e => { if (e.key === 'Enter') renameGroup(group.key, editingGroupName); if (e.key === 'Escape') setEditingGroupKey(null); }}
                                      onBlur={() => renameGroup(group.key, editingGroupName)}
                                    />
                                  ) : (
                                    <span
                                      className={`font-medium truncate ${sel ? 'text-white' : 'text-gray-800'}`}
                                      title="더블클릭하여 구역명 수정"
                                      onDoubleClick={e => { e.stopPropagation(); setEditingGroupKey(group.key); setEditingGroupName(group.name); }}
                                    >{group.name}</span>
                                  )}
                                  {/* 측정 포인트가 하나도 입력되지 않은 구역(통합 분류는 통합 포인트) — 일정·포인트 합계·예상 소요에서 빠지므로 눈에 띄게 */}
                                  {(() => {
                                    const z = activeZone || firstZone;
                                    if (!z || editingGroupKey === group.key) return null;
                                    const n = (f) => Number(getZoneValue(z, f)) || 0;
                                    const pts = COMBINED_CATS.includes(group.category) ? n('points_float') : n('points_float') + n('points_fall') + n('points_surface') + n('points_particle');
                                    return pts > 0 ? null : (
                                      <span className={`shrink-0 text-[10px] font-bold ${sel ? 'text-yellow-200' : 'text-red-600'}`} title="▶를 눌러 펼친 뒤 부유균·낙하균·표면균·부유입자 칸에 포인트 수를 입력하세요">**** 포인트 입력 필요 ****</span>
                                    );
                                  })()}
                                </div>
                              );
                            }
                            if (key === 'num') return <div key={key} className={`${base} font-mono ${sel ? 'text-blue-200' : 'text-gray-300'}`} style={{ ...wStyle, fontSize: 10 }}>{filteredIdx + 1}</div>;
                            if (key === 'category') return <div key={key} className={`${base} ${dim} truncate px-0.5`} style={{ ...wStyle, fontSize: 10 }}>{group.category}</div>;
                            if (key === 'clean_grade') return (
                              <div key={key} className={base} style={wStyle}>
                                {firstZone?.clean_grade
                                  ? <span className={`text-[9px] px-1 py-px rounded ${sel ? 'bg-blue-400 text-white' : (CLEAN_GRADE_COLORS[firstZone.clean_grade] || 'bg-gray-100 text-gray-500')}`}>{firstZone.clean_grade}</span>
                                  : <span className={`text-[9px] ${sel ? 'text-blue-200' : 'text-gray-300'}`}>—</span>}
                              </div>
                            );
                            if (key === 'start') return <div key={key} className={`${base} ${dim}`} style={{ ...wStyle, fontSize: 10 }}>{activeZone?.schedule_start || '—'}</div>;
                            if (key === 'startnum') return <div key={key} className={`${base} font-mono ${dim}`} style={{ ...wStyle, fontSize: 10 }}>{activeZone ? `${getZoneValue(activeZone, 'start_num') || 1}회차~` : '—'}</div>;
                            if (key === 'end') return <div key={key} className={`${base} ${dim}`} style={{ ...wStyle, fontSize: 10 }}>{fmtDate(stats.endDate)}</div>;
                            if (key === 'dday') return <div key={key} className={`${base} font-mono ${ddayColor(stats.dday, sel)}`} style={{ ...wStyle, fontSize: 10 }}>{ddayLabel(stats.dday)}</div>;
                            if (POINT_FIELD[key]) {
                              if (COMBINED_CATS.includes(group.category)) {
                                // 통합: 부유균 칸에만 통합값 표시, 나머지 3칸은 비움
                                return key === 'float'
                                  ? <div key={key} className={`${base} ${dim}`} style={{ ...wStyle, fontSize: 10 }} title="통합 측정포인트">{getZoneValue(activeZone || {}, 'points_float') ?? '—'}</div>
                                  : <div key={key} className={`${base} ${sel ? 'text-blue-300' : 'text-gray-200'}`} style={{ ...wStyle, fontSize: 10 }}>·</div>;
                              }
                              return <div key={key} className={`${base} ${dim}`} style={{ ...wStyle, fontSize: 10 }}>{getZoneValue(activeZone || {}, POINT_FIELD[key]) ?? '—'}</div>;
                            }
                            if (key === 'count') return <div key={key} className={`${base} font-mono ${dim}`} style={{ ...wStyle, fontSize: 10 }}>{stats.total ? `${stats.done}/${stats.total}` : '—'}</div>;
                            if (key === 'progress') return (
                              <div key={key} className={base} style={wStyle}>
                                {stats.status
                                  ? <span className={`text-[9px] px-1.5 py-px rounded font-medium ${sel ? 'bg-blue-400 text-white' : STATUS_STYLE[stats.status]}`}>{stats.status}</span>
                                  : <span className={`text-[9px] ${sel ? 'text-blue-200' : 'text-gray-300'}`}>—</span>}
                              </div>
                            );
                            if (key === 'grade') return (
                              <div key={key} className={base} style={wStyle}>
                                {activeZone && <span className={`text-[9px] px-1 py-px rounded font-bold ${sel ? 'bg-blue-400 text-white' : (GRADE_COLORS[activeZone.grade] || 'bg-gray-100 text-gray-600')}`}>{activeZone.grade}</span>}
                              </div>
                            );
                            return <div key={key} className={base} style={wStyle} />;
                          })}
                          {/* 마감 (행 삭제는 없음, 서브행에서 등급 삭제) */}
                          <div className="shrink-0 flex items-center justify-center" style={{ width: ACTION_W }}>
                            <button
                              onClick={e => { e.stopPropagation(); openCloseDialog(group); }}
                              className={`text-[10px] px-1 py-0.5 rounded border font-medium leading-none ${sel ? 'border-blue-300 text-blue-100 hover:bg-blue-500' : 'border-gray-200 text-gray-500 hover:bg-slate-100 hover:text-slate-700'}`}
                              title="지난 일정은 그대로 두고, 마감일 이후의 앞으로 일정을 없앱니다 (마감 기록에 남음)"
                            >마감</button>
                          </div>
                        </div>

                        {/* 확장된 서브행 (등급별 인라인 편집) */}
                        {isExpanded && (<>
                        {group.zones.map((zone) => {
                          const startVal = getZoneValue(zone, 'schedule_start') || '';
                          const cleanVal = getZoneValue(zone, 'clean_grade') || '';
                          const subStats = zoneStats(zone);
                          return (
                            <div key={zone.id}
                              className="flex items-center text-xs bg-blue-50/40 border-b border-blue-100"
                              style={{ height: 32 }}
                            >
                              <div className="shrink-0" style={{ width: HANDLE_W }} />
                              {colOrder.map(key => {
                                const wStyle = { width: colWidth(key) };
                                const cell = `flex items-center justify-center h-full shrink-0 border-r border-blue-100`;
                                if (key === 'name') return <div key={key} className={`flex items-center shrink-0 min-w-0 px-1 text-gray-500 text-[10px] truncate border-r border-blue-100`} style={wStyle}>{zone.name}</div>;
                                if (key === 'num') return <div key={key} className={cell} style={wStyle}><span className={`text-[9px] px-1 py-px rounded font-bold ${GRADE_COLORS[zone.grade] || 'bg-gray-100 text-gray-600'}`}>{zone.grade}</span></div>;
                                if (key === 'category') return (
                                  <div key={key} className={cell} style={wStyle}>
                                    <select value={getZoneValue(zone, 'category') || group.category} onChange={e => editGroupCategory(group.key, e.target.value)} onClick={e => e.stopPropagation()}
                                      className="text-[10px] border border-gray-200 rounded px-0.5 py-0.5 bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 w-full max-w-[56px]">
                                      {categories.map(c => <option key={c} value={c}>{c}</option>)}
                                    </select>
                                  </div>
                                );
                                if (key === 'clean_grade') return (
                                  <div key={key} className={cell} style={wStyle}>
                                    <select value={cleanVal} onChange={e => editZoneField(zone.id, 'clean_grade', e.target.value)} onClick={e => e.stopPropagation()}
                                      className="text-[10px] border border-gray-200 rounded px-0.5 py-0.5 bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 w-full max-w-[60px]">
                                      <option value="">—</option>
                                      {CLEAN_GRADES.map(g => <option key={g} value={g}>{g}</option>)}
                                    </select>
                                  </div>
                                );
                                if (key === 'start') return (
                                  <div key={key} className={cell} style={wStyle}>
                                    <input type="date" value={startVal} onChange={e => editZoneStart(zone.id, e.target.value)} onBlur={() => handleDateBlur(zone)} onClick={e => e.stopPropagation()}
                                      className="text-[10px] border border-gray-200 rounded px-0.5 py-0.5 bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 w-full" />
                                  </div>
                                );
                                if (key === 'startnum') {
                                  const tot = totalCount(zone) || 999;
                                  const snVal = getZoneValue(zone, 'start_num') || 1;
                                  return (
                                    <div key={key} className={cell} style={wStyle}>
                                      <input type="number" min="1" max={tot} value={snVal}
                                        onChange={e => editStartNum(zone.id, Math.max(1, Math.min(tot, parseInt(e.target.value) || 1)))}
                                        onClick={e => e.stopPropagation()}
                                        title="이 회차부터 다시 배치됩니다 (저장 시 이후 일정 재계산)"
                                        className="text-[10px] border border-gray-200 rounded px-0.5 py-0.5 bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 w-full max-w-[46px] text-center" />
                                    </div>
                                  );
                                }
                                if (key === 'end') return <div key={key} className={`${cell} text-[10px] text-gray-400`} style={wStyle}>{fmtDate(startVal ? subStats.endDate : null)}</div>;
                                if (key === 'dday') return <div key={key} className={`${cell} text-[10px] font-mono ${ddayColor(startVal ? subStats.dday : null, false)}`} style={wStyle}>{startVal ? ddayLabel(subStats.dday) : '—'}</div>;
                                if (POINT_FIELD[key]) {
                                  if (COMBINED_CATS.includes(zone.category)) {
                                    // 통합: 부유균 칸에만 통합 입력, 나머지 3칸은 비움
                                    if (key !== 'float') return <div key={key} className={`${cell} text-[9px] text-gray-300`} style={wStyle}>·</div>;
                                    const cval = getZoneValue(zone, 'points_float') ?? '';
                                    return (
                                      <div key={key} className={cell} style={wStyle}>
                                        <input type="number" min="0" max="999" value={cval} title="통합 측정포인트 (부유균·낙하균·표면균·부유입자)"
                                          onChange={e => editCombinedPoint(zone.id, e.target.value)} onClick={e => e.stopPropagation()}
                                          className="text-[10px] border border-gray-200 rounded px-0.5 py-0.5 bg-blue-50 focus:outline-none focus:ring-1 focus:ring-blue-500 w-full max-w-[40px] text-center" />
                                      </div>
                                    );
                                  }
                                  const val = getZoneValue(zone, POINT_FIELD[key]) ?? '';
                                  return (
                                    <div key={key} className={cell} style={wStyle}>
                                      <input type="number" min="0" max="999" value={val}
                                        onChange={e => editZoneField(zone.id, POINT_FIELD[key], e.target.value === '' ? null : Number(e.target.value))} onClick={e => e.stopPropagation()}
                                        className="text-[10px] border border-gray-200 rounded px-0.5 py-0.5 bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 w-full max-w-[40px] text-center" />
                                    </div>
                                  );
                                }
                                if (key === 'count') return <div key={key} className={`${cell} text-[10px] font-mono text-gray-400`} style={wStyle}>{subStats.total ? `${subStats.done}/${subStats.total}` : '—'}</div>;
                                if (key === 'progress') return (
                                  <div key={key} className={cell} style={wStyle}>
                                    {subStats.status ? <span className={`text-[9px] px-1.5 py-px rounded font-medium ${STATUS_STYLE[subStats.status]}`}>{subStats.status}</span> : <span className="text-[9px] text-gray-300">—</span>}
                                  </div>
                                );
                                if (key === 'grade') return <div key={key} className={cell} style={wStyle}><span className={`text-[9px] px-1 py-px rounded ${GRADE_COLORS[zone.grade] || 'bg-gray-100 text-gray-600'}`}>{zone.grade}</span></div>;
                                return <div key={key} className={cell} style={wStyle} />;
                              })}
                              {/* 삭제 버튼 */}
                              <div className="shrink-0 flex items-center justify-center" style={{ width: ACTION_W }}>
                                <button
                                  onClick={e => { e.stopPropagation(); handleDeleteZoneGrade(group.key, zone.id); }}
                                  className="text-gray-300 hover:text-red-500 text-xs leading-none"
                                  title="이 등급 삭제"
                                >✕</button>
                              </div>
                            </div>
                          );
                        })}
                        {/* 등급(구분) 추가 — 삭제한 P3/유지관리 등을 다시 추가 */}
                        {(() => {
                          const existing = new Set(group.zones.map(z => z.grade));
                          const missing = GRADES.filter(g => !existing.has(g));
                          if (missing.length === 0) return null;
                          return (
                            <div className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-50/40 border-b border-blue-100" style={{ paddingLeft: HANDLE_W + 4 }}>
                              <span className="text-[10px] text-gray-400">구분 추가</span>
                              {missing.map(g => (
                                <button key={g} onClick={e => { e.stopPropagation(); handleAddGrade(group, g); }}
                                  className={`text-[10px] px-1.5 py-0.5 rounded border border-dashed border-gray-300 hover:border-blue-400 hover:bg-blue-50 font-bold ${GRADE_COLORS[g] || 'text-gray-500'}`}>
                                  + {g}
                                </button>
                              ))}
                            </div>
                          );
                        })()}
                        </>)}
                      </div>
                    );
                  })}
                  {filteredGroups.length === 0 && (
                    <div className="text-center py-10 text-sm text-gray-400">
                      {folderFilter !== null ? '이 폴더에 속한 구역이 없습니다' : '구역이 없습니다'}
                    </div>
                  )}
                </div>
              </div>

              {/* 오른쪽: 폴더 패널 */}
              <div className="shrink-0 border-l border-gray-200 flex flex-col" style={{ width: 160 }}>
                <div className="px-3 py-1.5 text-xs font-semibold text-gray-500 bg-gray-50 border-b border-gray-200 shrink-0">일정그룹 (폴더)</div>
                <div className="flex-1 overflow-y-auto p-2 space-y-1">
                  {/* 전체 */}
                  <div
                    onClick={() => setFolderFilter(null)}
                    onDragOver={e => { e.preventDefault(); setDragOverFolder('__all__'); }}
                    onDragLeave={() => setDragOverFolder(null)}
                    onDrop={e => { e.preventDefault(); setDragOverFolder(null); }}
                    className={`flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs border cursor-pointer transition-colors ${folderFilter === null ? 'bg-blue-600 text-white border-blue-600' : 'bg-gray-50 border-gray-200 text-gray-600 hover:bg-blue-50 hover:border-blue-200'}`}
                  >
                    <span>📂</span>
                    <span className="font-medium flex-1">전체</span>
                    <span className={`shrink-0 text-[10px] ${folderFilter === null ? 'text-blue-200' : 'text-gray-400'}`}>{modalGroups.length}</span>
                  </div>
                  {/* 그룹 없음 */}
                  <div
                    onClick={() => setFolderFilter('__none__')}
                    onDragOver={e => { e.preventDefault(); setDragOverFolder('__none__'); }}
                    onDragLeave={() => setDragOverFolder(null)}
                    onDrop={e => handleFolderDrop(e, '')}
                    className={`flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs border cursor-pointer transition-colors ${folderFilter === '__none__' ? 'bg-blue-100 border-blue-400 text-blue-700' : dragOverFolder === '__none__' ? 'bg-blue-50 border-blue-300 text-blue-600' : 'bg-white border-gray-200 text-gray-500 hover:bg-gray-50'}`}
                  >
                    <span>📁</span>
                    <span className="flex-1">그룹 없음</span>
                    <span className="shrink-0 text-[10px] text-gray-400">{ungroupedCount()}</span>
                  </div>
                  {/* 폴더 목록 */}
                  {modalNamedGroups.map(g => (
                    <div
                      key={g.id}
                      onClick={() => { if (editingFolderId !== String(g.id)) setFolderFilter(String(g.id)); }}
                      onContextMenu={e => { e.preventDefault(); setFolderContextMenu({ x: e.clientX, y: e.clientY, groupId: g.id }); }}
                      onDragOver={e => { e.preventDefault(); setDragOverFolder(String(g.id)); }}
                      onDragLeave={() => setDragOverFolder(null)}
                      onDrop={e => handleFolderDrop(e, String(g.id))}
                      className={`flex items-center gap-1.5 px-2 py-1 rounded-lg text-xs border transition-colors ${folderFilter === String(g.id) ? 'bg-blue-600 text-white border-blue-600' : dragOverFolder === String(g.id) ? 'bg-blue-100 border-blue-400 text-blue-700' : 'bg-white border-gray-200 text-gray-700 hover:bg-blue-50 hover:border-blue-200'} ${editingFolderId === String(g.id) ? 'cursor-default' : 'cursor-pointer'}`}
                      title="우클릭: 이름 변경 · 삭제 · 순서 이동"
                    >
                      <span>📁</span>
                      {editingFolderId === String(g.id) ? (
                        <input
                          ref={focusRenameInput}
                          className="flex-1 min-w-0 text-xs border border-blue-400 rounded px-1 py-0.5 text-gray-800 bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                          value={editingFolderName}
                          onMouseDown={e => e.stopPropagation()}
                          onChange={e => setEditingFolderName(e.target.value)}
                          onClick={e => e.stopPropagation()}
                          onKeyDown={e => { if (e.key === 'Enter') { e.stopPropagation(); renameFolder(g.id, editingFolderName); } if (e.key === 'Escape') { renamingRef.current = true; setTimeout(() => { renamingRef.current = false; }, 0); setEditingFolderId(null); } }}
                          onBlur={() => renameFolder(g.id, editingFolderName)}
                        />
                      ) : (
                        <>
                          <span className="font-medium truncate flex-1">{g.name}</span>
                          <button
                            onClick={e => { e.stopPropagation(); setEditingFolderId(String(g.id)); setEditingFolderName(g.name); }}
                            className={`shrink-0 text-[10px] px-0.5 rounded hover:bg-black/10 ${folderFilter === String(g.id) ? 'text-blue-200 hover:text-white' : 'text-gray-300 hover:text-gray-600'}`}
                            title="이름 편집"
                          >✏</button>
                          <span className={`shrink-0 text-[10px] ${folderFilter === String(g.id) ? 'text-blue-200' : 'text-gray-400'}`}>{folderZoneCount(g)}</span>
                        </>
                      )}
                    </div>
                  ))}
                  {/* 새 폴더 */}
                  {showNewFolder ? (
                    <div className="space-y-1 pt-1">
                      <input
                        autoFocus
                        className="w-full text-xs border border-gray-300 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        placeholder="폴더명"
                        value={newFolderName}
                        onChange={e => setNewFolderName(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') addNewFolder(); if (e.key === 'Escape') setShowNewFolder(false); }}
                      />
                      <div className="flex gap-1">
                        <button onClick={addNewFolder} disabled={!newFolderName.trim()} className="flex-1 text-xs py-0.5 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-40">만들기</button>
                        <button onClick={() => { setShowNewFolder(false); setNewFolderName(''); }} className="flex-1 text-xs py-0.5 border border-gray-200 rounded text-gray-500 hover:bg-gray-50">취소</button>
                      </div>
                    </div>
                  ) : (
                    <button onClick={() => setShowNewFolder(true)} className="w-full flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs border border-dashed border-gray-300 text-gray-400 hover:bg-gray-50 hover:border-gray-400 hover:text-gray-600 transition-colors">
                      <span>+</span><span>새 폴더</span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* 상태 표시줄 */}
            <div className="flex items-center justify-between px-4 py-2.5 bg-gray-50 border-t border-gray-200 shrink-0">
              <span className="text-xs text-gray-500 truncate">
                {modalSelectedIdx !== null
                  ? `"${filteredGroups[modalSelectedIdx]?.name}" 선택 — 버튼·≡ 드래그로 이동 / 폴더에 드래그하여 그룹 배정 / 우클릭으로 그룹 배정`
                  : '구역 클릭 선택 후 이동, ≡ 드래그로 순서 변경, 우클릭으로 그룹 배정'}
              </span>
              <div className="flex gap-2 shrink-0">
                {savedNote && <span className="self-center text-xs font-semibold text-green-600">✓ 저장했습니다</span>}
                <button onClick={saveOrderModal} disabled={saving} className="px-4 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-semibold hover:bg-blue-700 disabled:opacity-50 transition-colors">{saving ? '저장 중…' : '저장'}</button>
                <button onClick={onClose} className="px-4 py-1.5 border border-gray-300 text-gray-600 rounded-lg text-xs hover:bg-gray-100 transition-colors">닫기</button>
              </div>
            </div>
          </>
        ) : activeTab === 'closed' ? (
          /* ─── 마감 기록 탭 ─── */
          <div className="flex flex-col flex-1 min-h-0">
            <p className="px-4 pt-3 pb-2 text-[11px] text-gray-400 shrink-0 leading-relaxed">
              마감한 일정의 기록입니다. 마감일까지의 지난 일정은 달력·간트차트·구역별 현황에 그대로 남아 있고, 마감일 이후의 앞으로 일정만 없어졌습니다.
              잘못 마감했으면 "마감 취소"로 다시 열 수 있습니다.
              <button type="button" onClick={openRevive} className="ml-2 px-2 py-0.5 text-[11px] font-medium text-red-600 border border-red-200 rounded hover:bg-red-50"
                title="실수로 지운 구역(마감 기록 삭제·등급 삭제)을 공유 데이터의 예전 기록에서 찾아 되살립니다">🗑 삭제한 구역 되살리기</button>
            </p>
            <div className="flex-1 overflow-auto px-4 pb-4 space-y-2">
              {closedGroups.length === 0 && <p className="text-sm text-gray-400 py-10 text-center">마감한 일정이 없습니다. 순서 / 그룹 탭의 각 구역 오른쪽 [마감] 버튼으로 마감하세요.</p>}
              {closedGroups.map(g => {
                const closedAt = g.zones[0]?.closed_at || '';
                const note = g.zones.find(z => z.closed_note)?.closed_note || '';
                const closedOn = g.zones.find(z => z.closed_on)?.closed_on || '';
                return (
                  <div key={g.key} className="border border-gray-200 rounded-lg px-3 py-2.5 bg-white">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-semibold text-gray-800">{g.name}</span>
                      <span className="text-[10px] px-1.5 py-px rounded bg-gray-100 text-gray-500">{g.category}</span>
                      <span className="text-[11px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-700 font-medium">마감 {closedAt}</span>
                      {closedOn && <span className="text-[10px] text-gray-300">기록 {closedOn.slice(0, 10)}</span>}
                      <div className="ml-auto flex items-center gap-1.5">
                        <button disabled={closedBusy} onClick={() => setClosedConfirm({ type: 'restore', group: g })}
                          className="text-xs px-2 py-1 rounded border border-gray-200 text-blue-600 hover:bg-blue-50 disabled:opacity-50">마감 취소</button>
                        <button disabled={closedBusy} onClick={() => setClosedConfirm({ type: 'delete', group: g })}
                          className="text-xs px-2 py-1 rounded border border-gray-200 text-red-500 hover:bg-red-50 disabled:opacity-50">기록 삭제</button>
                      </div>
                    </div>
                    {note && <p className="text-xs text-gray-500 mt-1 whitespace-pre-wrap">📝 {note}</p>}
                    <div className="flex flex-wrap gap-1.5 mt-1.5">
                      {g.zones.map(z => {
                        let kept = 0;
                        try { kept = calcMeasurements(z, statHolidayMap).length; } catch { /* ignore */ }
                        const tot = totalCount(z);
                        return (
                          <span key={z.id} className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${GRADE_COLORS[z.grade] || 'bg-gray-100 text-gray-600'}`}
                            title={`${z.grade}: 시작 ${z.schedule_start || '—'} · 마감일까지 ${kept}회 보존 / 계획 ${tot}회`}>
                            {z.grade} {kept}/{tot}회
                          </span>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          /* ─── 측정주기 설정 탭 ─── */
          <div className="flex flex-col flex-1 min-h-0">
            {/* 대분류 탭 (고정 4종) */}
            <div className="flex items-center gap-1.5 px-4 pt-2.5 pb-1.5 border-b border-gray-50 shrink-0 flex-wrap">
              <span className="text-[11px] text-gray-400 mr-1">대분류</span>
              {scopeMajors.map(m => (
                <button key={m} onClick={() => { setCycleMajorTab(m); setCycleCatTab(m); }}
                  className={`px-3 py-1 rounded-full text-xs font-semibold transition-colors ${cycleMajorTab === m ? 'bg-indigo-600 text-white' : 'bg-gray-100 text-gray-500 hover:bg-gray-200'}`}
                >{m}</button>
              ))}
            </div>
            {/* 소분류 pills (선택된 대분류 아래) */}
            <div className="flex items-center gap-1.5 px-4 py-2 border-b border-gray-100 shrink-0 flex-wrap">
              <span className="text-[11px] text-gray-400 mr-1">소분류</span>
              <button onClick={() => setCycleCatTab(cycleMajorTab)}
                className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${cycleCatTab === cycleMajorTab ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-500 hover:bg-gray-200'}`}
              >{cycleMajorTab} (기본)</button>
              {subCatsOf(cycleMajorTab).map(cat => (
                <button key={cat} onClick={() => setCycleCatTab(cat)}
                  className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${cycleCatTab === cat ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-500 hover:bg-gray-200'}`}
                >{cat}</button>
              ))}
              <div className="flex-1" />
              <div className="flex items-center gap-1">
                <input
                  className="text-xs border border-gray-300 rounded px-2 py-0.5 w-28 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  placeholder={`${cycleMajorTab} 소분류명`}
                  value={newCatName}
                  onChange={e => setNewCatName(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') addSubCategory(cycleMajorTab); }}
                />
                <button onClick={() => addSubCategory(cycleMajorTab)} disabled={!newCatName.trim() || !!cycleConfig[newCatName.trim()]}
                  className="text-xs px-2 py-0.5 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-40">+ 소분류</button>
              </div>
            </div>
            <div className="px-4 py-2 border-b border-gray-100 flex items-center justify-between shrink-0 flex-wrap gap-2">
              {!MAJOR_CATS.includes(cycleCatTab) ? (
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-gray-400">소분류명</span>
                  <input value={renameCatName} onChange={e => setRenameCatName(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { renameSubCategory(cycleCatTab, renameCatName); } }}
                    className="text-xs border border-gray-300 rounded px-2 py-1 w-32 focus:outline-none focus:ring-1 focus:ring-blue-500" />
                  <button onClick={() => renameSubCategory(cycleCatTab, renameCatName)}
                    disabled={!renameCatName.trim() || renameCatName.trim() === cycleCatTab || !!cycleConfig[renameCatName.trim()]}
                    className="text-xs px-2 py-1 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-40">이름변경</button>
                </div>
              ) : (
                <p className="text-xs text-gray-400">등급별 측정 횟수·간격을 설정합니다. 변경 시 달력 일정이 즉시 재계산됩니다.</p>
              )}
              <div className="flex gap-2">
                {!BUILTIN_CATS.includes(cycleCatTab) && (
                  <button onClick={() => removeCycleCategory(cycleCatTab)} className="text-xs px-2 py-1 bg-red-50 text-red-500 rounded hover:bg-red-100">분류 삭제</button>
                )}
                <button onClick={() => resetCycleCategory(cycleCatTab)} className="text-xs px-2 py-1 bg-gray-100 text-gray-500 rounded hover:bg-gray-200">기본값</button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {CYCLE_GRADES.map(grade => {
                const phases = cycleConfig[cycleCatTab]?.[grade] || [];
                const totalCnt = phases.reduce((s, p) => s + (p.count || 0), 0);
                return (
                  <div key={grade} className="border border-gray-200 rounded-xl overflow-hidden">
                    <div className="flex items-center justify-between px-3 py-2 bg-gray-50 border-b border-gray-100">
                      <div className="flex items-center gap-2">
                        <span className={`text-xs font-bold px-2 py-0.5 rounded ${GRADE_COLORS[grade] || 'bg-gray-100 text-gray-600'}`}>{grade}</span>
                        <span className="text-xs text-gray-400">총 {totalCnt}회</span>
                      </div>
                      <button onClick={() => addCyclePhase(cycleCatTab, grade)} className="text-xs px-2 py-0.5 bg-blue-50 text-blue-600 rounded hover:bg-blue-100 font-medium">+ 구간</button>
                    </div>
                    <div className="divide-y divide-gray-50">
                      {phases.length === 0 && <p className="px-3 py-2 text-xs text-gray-400 italic">구간 없음 — + 구간으로 추가</p>}
                      {phases.map((phase, idx) => {
                        // 구형 데이터 호환 — unit/interval 보강
                        const unit = phase.unit || (
                          phase.type === 'monthly' ? 'month' :
                          phase.type === 'quarterly' ? 'month' :
                          phase.type === 'weekly' ? 'week' :
                          phase.type === 'biweekly' ? 'week' : 'day'
                        );
                        const interval = phase.interval ?? (
                          phase.type === 'quarterly' ? 3 :
                          phase.type === 'biweekly' ? 2 :
                          phase.intervalDays ?? 1
                        );
                        // 기간(동안) — 구형 데이터는 count*interval로 환산해 표시
                        const durationUnit = phase.durationUnit || unit;
                        const durationValue = phase.durationValue ?? ((phase.count || 1) * interval);
                        const count = phase.durationValue != null
                          ? computePhaseCount(durationValue, durationUnit, interval, unit)
                          : (phase.count || 1);
                        return (
                          <div key={idx} className="flex items-center gap-1.5 px-3 py-2 flex-wrap">
                            <span className="text-[10px] text-gray-300 w-4 shrink-0">{idx + 1}</span>
                            {/* 기간: N 일/주/월/년 동안 */}
                            <input type="number" min="1" max="999" value={durationValue}
                              onChange={e => editCyclePhase(cycleCatTab, grade, idx, 'durationValue', e.target.value)}
                              className="w-12 text-xs border border-gray-200 rounded px-1 py-1 text-center focus:outline-none focus:ring-1 focus:ring-blue-500" />
                            <select value={durationUnit}
                              onChange={e => editCyclePhase(cycleCatTab, grade, idx, 'durationUnit', e.target.value)}
                              className="text-xs border border-gray-200 rounded px-1 py-1 bg-white focus:outline-none focus:ring-1 focus:ring-blue-500">
                              {DURATION_UNITS.map(u => <option key={u.value} value={u.value}>{u.label}</option>)}
                            </select>
                            <span className="text-xs text-gray-400">동안</span>
                            {/* 간격: N 일/주/개월 간격으로 */}
                            <input type="number" min="1" max="365" value={interval}
                              onChange={e => editCyclePhase(cycleCatTab, grade, idx, 'interval', e.target.value)}
                              className="w-12 text-xs border border-gray-200 rounded px-1 py-1 text-center focus:outline-none focus:ring-1 focus:ring-blue-500" />
                            <select value={unit}
                              onChange={e => editCyclePhase(cycleCatTab, grade, idx, 'unit', e.target.value)}
                              className="text-xs border border-gray-200 rounded px-1 py-1 bg-white focus:outline-none focus:ring-1 focus:ring-blue-500">
                              {CYCLE_UNITS.map(u => <option key={u.value} value={u.value}>{u.label}</option>)}
                            </select>
                            <span className="text-xs text-gray-400">간격으로</span>
                            {/* 횟수: 자동 계산 or 수동 입력 */}
                            <input type="number" min="1" max="999" value={count}
                              onChange={e => editCyclePhase(cycleCatTab, grade, idx, 'count', e.target.value)}
                              title="측정 횟수 (수동 입력 가능)"
                              className="w-12 text-xs font-semibold text-blue-600 border border-gray-200 rounded px-1 py-1 text-center focus:outline-none focus:ring-1 focus:ring-blue-500" />
                            <span className="text-xs text-gray-400">회</span>
                            <button onClick={() => removeCyclePhase(cycleCatTab, grade, idx)} className="ml-auto text-xs text-gray-300 hover:text-red-500 shrink-0" title="단계 삭제">✕</button>
                          </div>
                        );
                      })}
                      <button onClick={() => addCyclePhase(cycleCatTab, grade)}
                        className="w-full px-3 py-1.5 text-xs text-blue-600 hover:bg-blue-50 border-t border-gray-50 font-medium">
                        + 구간 추가
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="flex items-center justify-end gap-2 px-4 py-2.5 bg-gray-50 border-t border-gray-200 shrink-0">
              <span className="text-xs text-gray-400 mr-auto">측정주기는 변경 즉시 저장됩니다</span>
              <button onClick={onClose} className="px-4 py-1.5 border border-gray-300 text-gray-600 rounded-lg text-xs hover:bg-gray-100 transition-colors">닫기</button>
            </div>
          </div>
        )}

        {/* 크기 조절 핸들 */}
        {!docked && (
          <div onMouseDown={startResize} className="absolute bottom-0 right-0 cursor-se-resize" style={{ width: 16, height: 16 }}>
            <svg viewBox="0 0 16 16" fill="none" width="16" height="16">
              <path d="M16 4L4 16" stroke="#9ca3af" strokeWidth="1.5" />
              <path d="M16 9L9 16" stroke="#9ca3af" strokeWidth="1.5" />
              <path d="M16 14L14 16" stroke="#9ca3af" strokeWidth="1.5" />
            </svg>
          </div>
        )}

        {error && (
          <div className="absolute top-12 left-1/2 -translate-x-1/2 bg-red-500 text-white px-4 py-2 rounded-lg shadow-lg text-xs z-10 flex items-center gap-2">
            <span>{error}</span>
            <button onClick={() => setError(null)} className="text-red-200 hover:text-white">✕</button>
          </div>
        )}
      </div>

      {/* 우클릭 컨텍스트 메뉴 — 하단 공간이 부족하면 위쪽으로 펼치고, 그래도 넘치면 스크롤 */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="fixed bg-white rounded-xl shadow-2xl border border-gray-200 py-1 z-[600] min-w-36 overflow-y-auto"
          style={{
            left: contextMenuStyle?.left ?? contextMenu.x,
            top: contextMenuStyle?.top ?? contextMenu.y,
            maxHeight: contextMenuStyle?.maxHeight,
            pointerEvents: 'auto',
          }}
        >
          <div className="px-3 py-1.5 text-[10px] font-semibold text-gray-400 uppercase tracking-wide border-b border-gray-100">📁 그룹 배정</div>
          <button
            onClick={() => { modalAssignGroup(contextMenu.groupIdx, ''); setContextMenu(null); }}
            className="w-full text-left px-3 py-1.5 text-xs text-gray-600 hover:bg-gray-50"
          >그룹 없음</button>
          {modalNamedGroups.map(g => (
            <button
              key={g.id}
              onClick={() => { modalAssignGroup(contextMenu.groupIdx, String(g.id)); setContextMenu(null); }}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-700 hover:bg-blue-50 hover:text-blue-700"
            >
              📁 {g.name}
            </button>
          ))}
        </div>
      )}

      {/* 폴더(일정그룹) 이름 우클릭 메뉴 — 이름 변경 / 삭제 / 순서 이동 */}
      {folderContextMenu && (() => {
        const idx = modalNamedGroups.findIndex(g => String(g.id) === String(folderContextMenu.groupId));
        const g = modalNamedGroups[idx];
        if (!g) return null;
        return (
          <div
            ref={folderContextMenuRef}
            className="fixed bg-white rounded-xl shadow-2xl border border-gray-200 py-1 z-[600] min-w-36 overflow-y-auto"
            style={{
              left: folderContextMenuStyle?.left ?? folderContextMenu.x,
              top: folderContextMenuStyle?.top ?? folderContextMenu.y,
              maxHeight: folderContextMenuStyle?.maxHeight,
              pointerEvents: 'auto',
            }}
          >
            <div className="px-3 py-1.5 text-[10px] font-semibold text-gray-400 uppercase tracking-wide border-b border-gray-100 truncate">📁 {g.name}</div>
            <button
              onClick={() => { setEditingFolderId(String(g.id)); setEditingFolderName(g.name); setFolderContextMenu(null); }}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-700 hover:bg-blue-50 hover:text-blue-700"
            >✏ 이름 변경</button>
            <button
              onClick={() => { moveFolder(g.id, -1); setFolderContextMenu(null); }}
              disabled={idx === 0}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-700 hover:bg-blue-50 hover:text-blue-700 disabled:text-gray-300 disabled:hover:bg-transparent"
            >🔼 위로 이동</button>
            <button
              onClick={() => { moveFolder(g.id, 1); setFolderContextMenu(null); }}
              disabled={idx === modalNamedGroups.length - 1}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-700 hover:bg-blue-50 hover:text-blue-700 disabled:text-gray-300 disabled:hover:bg-transparent"
            >🔽 아래로 이동</button>
            <div className="border-t border-gray-100 my-1" />
            <button
              onClick={() => { deleteFolder(g.id); setFolderContextMenu(null); }}
              className="w-full text-left px-3 py-1.5 text-xs text-red-500 hover:bg-red-50"
            >🗑 삭제</button>
          </div>
        );
      })()}

      {/* 마감 확인 */}
      {closeDlg && (() => {
        const { keep, drop } = closeCounts(closeDlg.group, closeDlg.date);
        return (
          <div className="fixed inset-0 z-[700] flex items-center justify-center bg-black/40" onClick={() => !closedBusy && setCloseDlg(null)} style={{ pointerEvents: 'auto' }}>
            <div className="bg-white rounded-2xl shadow-2xl w-96 p-5" onClick={e => e.stopPropagation()}>
              <h3 className="text-base font-bold text-gray-900 mb-0.5">일정 마감</h3>
              <p className="text-sm text-gray-600 mb-3"><b>{closeDlg.group.name}</b> <span className="text-gray-400">({closeDlg.group.zones.map(z => z.grade).join('·')})</span></p>
              <label className="block text-xs text-gray-500 mb-1">마감일</label>
              <input type="date" value={closeDlg.date} onChange={e => setCloseDlg(d => ({ ...d, date: e.target.value }))}
                className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm mb-2" />
              <div className="text-xs rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 mb-3 leading-relaxed">
                마감일({closeDlg.date || '—'})까지 <b className="text-emerald-600">{keep}회 보존</b> · 그 뒤 <b className="text-red-500">{drop}회 삭제</b>
                <span className="text-gray-400"> (달력·간트에서 앞으로 일정이 사라집니다)</span>
              </div>
              <label className="block text-xs text-gray-500 mb-1">마감 사유·메모 (선택, 마감 기록에 남습니다)</label>
              <textarea value={closeDlg.note} onChange={e => setCloseDlg(d => ({ ...d, note: e.target.value }))} rows={3}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm resize-none mb-4" placeholder="예: 설비 철거로 모니터링 종료" />
              <div className="flex gap-2 justify-end">
                <button disabled={closedBusy} onClick={() => setCloseDlg(null)} className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">취소</button>
                <button disabled={closedBusy || !closeDlg.date} onClick={doClose} className="px-4 py-2 text-sm font-semibold text-white bg-slate-700 rounded-lg hover:bg-slate-800 disabled:opacity-50">{closedBusy ? '마감 중…' : '마감'}</button>
              </div>
            </div>
          </div>
        );
      })()}
      {revive && (
        <div className="fixed inset-0 z-[700] flex items-center justify-center bg-black/40" onClick={() => !revive.busy && setRevive(null)} style={{ pointerEvents: 'auto' }}>
          <div className="bg-white rounded-2xl shadow-2xl w-[34rem] max-w-[95vw] max-h-[80vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="px-5 pt-4 pb-2">
              <h3 className="text-base font-bold text-gray-900">🗑 삭제한 구역 되살리기</h3>
              <p className="text-[11px] text-gray-400 mt-0.5">공유 데이터의 최근 수정 기록{revive.revisions ? ` ${revive.revisions}개` : ''}에서, 지금은 없는 구역을 찾았습니다. 되살리면 측정 데이터·완료 표시·일정그룹도 함께 돌아옵니다.</p>
            </div>
            <div className="flex-1 overflow-y-auto px-5 pb-2">
              {revive.loading ? <p className="py-6 text-sm text-gray-400 text-center">예전 기록을 찾는 중… (수십 초 걸릴 수 있습니다)</p>
                : revive.error ? <p className="py-6 text-sm text-red-500 text-center">{revive.error}</p>
                : revive.list.length === 0 ? <p className="py-6 text-sm text-gray-400 text-center">되살릴 구역이 없습니다.</p>
                : revive.list.map(c => {
                  const on = revive.sel.has(c.id);
                  return (
                    <label key={c.id} className={`flex items-start gap-2 px-3 py-2 mb-1.5 rounded-lg border cursor-pointer ${on ? 'border-blue-400 bg-blue-50' : 'border-gray-200 hover:bg-gray-50'}`}>
                      <input type="checkbox" checked={on} className="mt-1" onChange={() => setRevive(v => { const sel = new Set(v.sel); if (sel.has(c.id)) sel.delete(c.id); else sel.add(c.id); return { ...v, sel }; })} />
                      <div className="flex-1 min-w-0 text-sm">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <b className="text-gray-800">{c.name}</b>
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">{c.category}</span>
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 font-bold">{c.grade}</span>
                          {c.closed_at && <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-600">마감 {c.closed_at}</span>}
                        </div>
                        <div className="text-[11px] text-gray-400 mt-0.5">
                          시작 {c.schedule_start || '—'} · 측정 데이터 {c.mdCount}건{c.hasCompletions ? ' · 완료 표시 있음' : ''} · 마지막으로 있던 기록 {String(c.at).slice(0, 16).replace('T', ' ')}
                          {c.closed_note && <span className="block">📝 {c.closed_note}</span>}
                        </div>
                      </div>
                    </label>
                  );
                })}
            </div>
            <div className="px-5 py-3 border-t border-gray-100 flex gap-2 justify-end">
              <button onClick={() => setRevive(null)} disabled={revive.busy} className="px-3 py-1.5 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">닫기</button>
              <button onClick={doRevive} disabled={!revive.sel?.size || revive.busy} className="px-3 py-1.5 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-40">
                {revive.busy ? '되살리는 중…' : `선택한 ${revive.sel?.size || 0}개 되살리기`}
              </button>
            </div>
          </div>
        </div>
      )}

      {schedHist && (
        <div className="fixed inset-0 z-[700] flex items-center justify-center bg-black/40" style={{ pointerEvents: 'auto' }} onClick={() => !schedHist.loading && !schedHist.saving && setSchedHist(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-[52rem] max-w-[96vw] max-h-[88vh] flex flex-col p-5" onClick={e => e.stopPropagation()}>
            <h3 className="text-base font-bold text-gray-900 mb-1">🕘 일정 변경 기록</h3>
            <p className="text-xs text-gray-500 mb-3">공유 기록에서 구역마다 <b>지금과 다른 예전 일정</b>(시작일·시작 회차·등급·요일 규칙·옮긴 회차)을 찾았습니다. 되돌릴 일정을 고르고 [되돌리기]를 누르면 그 일정으로 다시 계산됩니다. 이름·포인트·마감은 그대로입니다.</p>
            {schedHist.loading ? <p className="py-10 text-center text-sm text-gray-500">공유 기록을 살펴보는 중… (최근 100개 기록, 1~2분 걸릴 수 있습니다)</p>
              : schedHist.error ? <p className="py-6 text-center text-sm text-red-600">{schedHist.error}</p>
              : schedHist.done != null ? <p className="py-6 text-center text-sm text-green-700 font-semibold">{schedHist.done}개 구역을 예전 일정으로 되돌렸습니다. 달력에서 확인해 주세요.</p>
              : !schedHist.rows.length ? <p className="py-6 text-center text-sm text-gray-500">최근 기록({schedHist.revCount}개{schedHist.oldest ? `, ${schedHist.oldest.slice(0, 10)}부터` : ''})에는 일정이 바뀐 구역이 없습니다.</p>
              : (
                <div className="flex-1 overflow-y-auto border border-gray-100 rounded-lg divide-y divide-gray-100 mb-3">
                  {schedHist.rows.map(({ zone, versions }) => {
                    const zid = String(zone.id);
                    const pick = schedHist.pick[zid] || '';
                    const cz = { ...zone, ...(localEdits[zone.id] || {}) };
                    return (
                      <div key={zid} className="px-3 py-2 text-xs">
                        <div className="flex items-center gap-2 mb-1">
                          <b className="text-gray-800">{zone.name}</b><span className="text-gray-400">[{zone.grade}] {zone.category}</span>
                          <span className="ml-auto text-gray-500">지금: 시작 <b className="tabular-nums">{cz.schedule_start || '—'}</b>{(cz.start_num || 1) > 1 ? ` (${cz.start_num}회차부터)` : ''}</span>
                        </div>
                        <label className="flex items-start gap-2 py-0.5 text-gray-500"><input type="radio" name={`sh${zid}`} checked={!pick} onChange={() => setSchedHist(p => ({ ...p, pick: { ...p.pick, [zid]: '' } }))} className="mt-0.5" />지금 일정 그대로</label>
                        {versions.map(v => (
                          <label key={v.key} className={`flex items-start gap-2 py-1 px-1 rounded ${pick === v.key ? 'bg-blue-50' : 'hover:bg-gray-50'}`}>
                            <input type="radio" name={`sh${zid}`} checked={pick === v.key} onChange={() => setSchedHist(p => ({ ...p, pick: { ...p.pick, [zid]: v.key } }))} className="mt-0.5" />
                            <span className="flex-1 min-w-0">
                              <span className="font-semibold text-gray-800">시작 {v.z.schedule_start || '—'}{(v.z.start_num || 1) > 1 ? ` (${v.z.start_num}회차부터)` : ''}</span>
                              {v.z.grade !== zone.grade && <span className="ml-1 text-amber-600">등급 {v.z.grade}</span>}
                              {Object.keys(v.z.schedule_overrides || {}).length > 0 && <span className="ml-1 text-gray-400">옮긴 회차 {Object.keys(v.z.schedule_overrides).length}건</span>}
                              <span className="ml-2 text-[10px] text-gray-400">{v.from && v.from !== v.at ? `${v.from.slice(0, 10)} ~ ` : '~ '}{v.at.slice(0, 16).replace('T', ' ')} 기록</span>
                              <span className="block text-[10px] text-gray-500 truncate" title={v.dates}>{v.dates}</span>
                            </span>
                          </label>
                        ))}
                      </div>
                    );
                  })}
                </div>
              )}
            <div className="flex gap-2 justify-end">
              <button type="button" disabled={schedHist.loading || schedHist.saving} onClick={() => setSchedHist(null)} className="px-3 py-1.5 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200 disabled:opacity-40">{schedHist.done != null ? '닫기' : '취소'}</button>
              {schedHist.rows?.length > 0 && schedHist.done == null && (() => {
                const n = Object.values(schedHist.pick || {}).filter(Boolean).length;
                return <button type="button" disabled={schedHist.saving || !n} onClick={applySchedHistory} className="px-3 py-1.5 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-40">{schedHist.saving ? '되돌리는 중…' : `${n}개 구역 되돌리기`}</button>;
              })()}
            </div>
          </div>
        </div>
      )}

      {doneFix && (
        <div className="fixed inset-0 z-[700] flex items-center justify-center bg-black/40" style={{ pointerEvents: 'auto' }} onClick={() => !doneFix.loading && !doneFix.saving && setDoneFix(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-[34rem] max-w-[95vw] max-h-[85vh] flex flex-col p-5" onClick={e => e.stopPropagation()}>
            <h3 className="text-base font-bold text-gray-900 mb-1">↩ 완료 일정 되돌리기</h3>
            <p className="text-xs text-gray-500 mb-3">완료한 회차가 완료할 때와 다른 날짜에 보이면, 공유 기록에서 <b>완료한 그 시점의 날짜</b>를 찾아 그 날로 되돌리고 고정합니다. 앞으로는 시작일을 바꿔도 완료한 회차는 움직이지 않습니다.</p>
            {doneFix.loading ? <p className="py-8 text-center text-sm text-gray-500">공유 기록을 살펴보는 중… (기록이 많으면 1~2분 걸릴 수 있습니다)</p>
              : doneFix.error ? <p className="py-6 text-center text-sm text-red-600">{doneFix.error}</p>
              : doneFix.done != null ? <p className="py-6 text-center text-sm text-green-700 font-semibold">완료 일정 {doneFix.done}건을 원래 날짜로 되돌렸습니다.</p>
              : !doneFix.rows.length ? <p className="py-6 text-center text-sm text-gray-500">되돌릴 완료 일정이 없습니다. (완료한 회차가 모두 완료할 때의 날짜에 있습니다)</p>
              : (
                <>
                  <label className="flex items-center gap-1.5 text-xs text-gray-600 mb-1">
                    <input type="checkbox" checked={doneFix.pick.size === doneFix.rows.length} onChange={e => setDoneFix(p => ({ ...p, pick: e.target.checked ? new Set(p.rows.map(r => r.key)) : new Set() }))} />
                    전체 {doneFix.rows.length}건
                  </label>
                  <div className="flex-1 overflow-y-auto border border-gray-100 rounded-lg divide-y divide-gray-50 mb-3">
                    {doneFix.rows.map(r => (
                      <label key={r.key} className="flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-gray-50">
                        <input type="checkbox" checked={doneFix.pick.has(r.key)} onChange={e => setDoneFix(p => { const n = new Set(p.pick); if (e.target.checked) n.add(r.key); else n.delete(r.key); return { ...p, pick: n }; })} />
                        <span className="flex-1 min-w-0 truncate"><b>{r.zone.name}</b> [{r.zone.grade}] {r.num}회차</span>
                        <span className="tabular-nums text-gray-400 line-through">{r.cur || '—'}</span>
                        <span className="text-gray-400">→</span>
                        <span className="tabular-nums font-semibold text-blue-700">{r.to}</span>
                      </label>
                    ))}
                  </div>
                </>
              )}
            <div className="flex gap-2 justify-end">
              <button type="button" disabled={doneFix.loading || doneFix.saving} onClick={() => setDoneFix(null)} className="px-3 py-1.5 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200 disabled:opacity-40">{doneFix.done != null ? '닫기' : '취소'}</button>
              {doneFix.rows?.length > 0 && doneFix.done == null && (
                <button type="button" disabled={doneFix.saving || !doneFix.pick.size} onClick={applyDoneRestore} className="px-3 py-1.5 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-40">{doneFix.saving ? '되돌리는 중…' : `${doneFix.pick.size}건 되돌리기`}</button>
              )}
            </div>
          </div>
        </div>
      )}

      {folderDelConfirm && (
        <div className="fixed inset-0 z-[700] flex items-center justify-center bg-black/40" onClick={() => setFolderDelConfirm(null)} style={{ pointerEvents: 'auto' }}>
          <div className="bg-white rounded-2xl shadow-2xl w-80 p-5" onClick={e => e.stopPropagation()}>
            <p className="text-sm text-gray-800 mb-4">“{folderDelConfirm.name}” 그룹을 삭제할까요?<br /><span className="text-xs text-gray-500">그룹에 속한 구역은 삭제되지 않고 그룹 배정만 해제됩니다.</span></p>
            <div className="flex gap-2 justify-end">
              <button onClick={() => setFolderDelConfirm(null)} className="px-3 py-1.5 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">취소</button>
              <button autoFocus onClick={() => doDeleteFolder(folderDelConfirm.id)} className="px-3 py-1.5 text-sm font-semibold text-white bg-red-500 rounded-lg hover:bg-red-600">삭제</button>
            </div>
          </div>
        </div>
      )}

      {closedConfirm && (
        <div className="fixed inset-0 z-[700] flex items-center justify-center bg-black/40" onClick={() => setClosedConfirm(null)} style={{ pointerEvents: 'auto' }}>
          <div className="bg-white rounded-2xl shadow-2xl w-80 p-5" onClick={e => e.stopPropagation()}>
            <p className="text-sm text-gray-800 mb-4">
              {closedConfirm.type === 'restore'
                ? <>“{closedConfirm.group.name}” 마감을 취소하고 다시 진행 일정으로 되돌릴까요? 마감으로 없어졌던 앞으로 일정이 다시 계산됩니다.</>
                : <>“{closedConfirm.group.name}” 마감 기록을 완전히 삭제할까요? 이 구역({closedConfirm.group.zones.map(z => z.grade).join('·')})과 지난 일정·측정 데이터가 함께 지워집니다. (잘못 지웠으면 '삭제한 구역 되살리기'로 공유 기록에서 되살릴 수 있습니다)</>}
            </p>
            <div className="flex gap-2 justify-end">
              <button onClick={() => setClosedConfirm(null)} className="px-3 py-1.5 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200">취소</button>
              <button onClick={() => { const c = closedConfirm; setClosedConfirm(null); (c.type === 'restore' ? doRestore : doDeleteClosed)(c.group); }}
                className={`px-3 py-1.5 text-sm font-semibold text-white rounded-lg ${closedConfirm.type === 'restore' ? 'bg-blue-600 hover:bg-blue-700' : 'bg-red-500 hover:bg-red-600'}`}>
                {closedConfirm.type === 'restore' ? '마감 취소' : '삭제'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
