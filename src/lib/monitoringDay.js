// 월별 모니터링 일정(구역별 측정 일정)을 날짜별로 계산하는 공용 함수.
// 달력(CalendarView)과 TEST 업무 배치판의 [환경모니터링] 구역이 같은 규칙으로 같은 결과를 보게 하려고 한곳에 둔다.
import { format } from 'date-fns';
import { calcMeasurements, GRADE_PRIORITY, DEFAULT_SCHEDULE_SPECS, getMajorCat, getDragBounds, zoneAutoSig } from './schedule';

// 저장된 주기 설정을 기본 설정 위에 합친다(기본 분류 + 사용자가 추가한 소분류, __major 같은 메타 키 보존).
export function mergeScheduleConfig(backend) {
  const base = JSON.parse(JSON.stringify(DEFAULT_SCHEDULE_SPECS));
  if (backend && typeof backend === 'object') {
    for (const cat of Object.keys(backend)) {
      if (!base[cat]) base[cat] = {};
      const src = backend[cat];
      if (src && typeof src === 'object') {
        for (const key of Object.keys(src)) {
          if (Array.isArray(src[key]) || key.startsWith('__')) base[cat][key] = src[key];
        }
      }
    }
  }
  return base;
}

// 일정관리 전체 순서: 구역명 그룹(분류+이름)의 최소 sort_order 순, 그룹 안에서는 등급 우선순위 순.
export function buildZoneOrderRank(zones) {
  const groups = {};
  zones.forEach(z => {
    const key = `${z.category}|||${z.name}`;
    (groups[key] || (groups[key] = { name: z.name, zones: [] })).zones.push(z);
  });
  const arr = Object.values(groups);
  arr.forEach(g => g.zones.sort((a, b) => (GRADE_PRIORITY[b.grade] || 0) - (GRADE_PRIORITY[a.grade] || 0)));
  arr.sort((a, b) =>
    (Math.min(...a.zones.map(z => z.sort_order ?? 1e9)) - Math.min(...b.zones.map(z => z.sort_order ?? 1e9)))
    || a.name.localeCompare(b.name)
  );
  const rank = {};
  let i = 0;
  arr.forEach(g => g.zones.forEach(z => { rank[z.id] = i++; }));
  return rank;
}

// 날짜('yyyy-MM-dd') → [{ zone, measurement }]. 같은 구역명의 서로 다른 등급(P1/P2/P3/유지관리)이 같은 날에
// 겹치지 않도록 구역명 그룹 단위로 공유 usedDates를 쓰고, 시작일 → 등급 우선순위 순으로 자리를 잡는다.
// 휴일·주말에 걸려 옮겨야 하는 측정은 '가장 일정이 적은 날'로 보낸다 — 두 번 계산한다.
//   1) 원래 날짜(근무일)에 잡히는 일정과 수동으로 옮긴 일정의 날짜별 개수를 센다.
//   2) 그 개수를 기준으로, 휴일·주말에 걸린 측정을 측정주기 창 안에서 가장 한가한 근무일로 배치한다.
//      groups(일정 관리의 폴더 [{ id, zoneIds }])를 주면 같은 폴더의 구역이 이미 잡힌 날을 먼저 골라 그룹끼리 묶이게 한다.
export function buildScheduleByDate(zones, scheduleAvoid, zoneOrderRank, groups = []) {
  const groupOf = {};
  (groups || []).forEach(g => (g?.zoneIds || []).forEach(id => { if (groupOf[String(id)] == null) groupOf[String(id)] = g.id; }));
  const gidOf = (zone) => groupOf[String(zone.id)] ?? null;
  const byName = {};
  zones.forEach(zone => {
    if (!zone.schedule_start) return;
    const key = `${zone.category}|||${zone.name}`;
    (byName[key] || (byName[key] = [])).push(zone);
  });
  const nameGroups = Object.values(byName);
  nameGroups.forEach(groupZones => groupZones.sort((a, b) =>
    (a.schedule_start || '').localeCompare(b.schedule_start || '')
    || (GRADE_PRIORITY[b.grade] || 0) - (GRADE_PRIORITY[a.grade] || 0)
  ));
  const load = {}, groupLoad = {};
  nameGroups.forEach(groupZones => {
    const used = new Set();
    groupZones.forEach(zone => {
      const gid = gidOf(zone);
      calcMeasurements(zone, scheduleAvoid, used).forEach(m => {
        if (m.shifted && m.auto !== 'frozen') return; // 고정해 둔 휴일 이동 날짜는 이미 정해진 일정으로 센다
        const key = format(m.date, 'yyyy-MM-dd');
        load[key] = (load[key] || 0) + 1;
        if (gid != null) { const gl = groupLoad[gid] || (groupLoad[gid] = {}); gl[key] = (gl[key] || 0) + 1; }
      });
    });
  });
  const map = {};
  nameGroups.forEach(groupZones => {
    const used = new Set();
    groupZones.forEach(zone => {
      calcMeasurements(zone, scheduleAvoid, used, { load, groupLoad, groupId: gidOf(zone) }).forEach(m => {
        const key = format(m.date, 'yyyy-MM-dd');
        if (!map[key]) map[key] = [];
        map[key].push({ zone, measurement: m });
      });
    });
  });
  Object.values(map).forEach(arr => arr.sort((a, b) =>
    (zoneOrderRank[a.zone.id] ?? 1e9) - (zoneOrderRank[b.zone.id] ?? 1e9) || a.zone.name.localeCompare(b.zone.name)
  ));
  return map;
}

// 이번 계산에서 새로 고른 휴일 이동 날짜(measurement.auto === 'new') → { zoneId: { 회차: 'yyyy-MM-dd' } }
// 이미 같은 값으로 고정돼 있는 것은 빼서, 고정 → 다시 계산이 반복되지 않게 한다.
export function collectNewAutoShift(scheduleByDate) {
  const out = {};
  Object.entries(scheduleByDate || {}).forEach(([ds, arr]) => (arr || []).forEach(({ zone, measurement: m }) => {
    if (m?.auto !== 'new') return;
    const cur = zone.auto_shift && zone.auto_shift.sig === zoneAutoSig(zone) ? zone.auto_shift.dates?.[m.num] : null;
    if (cur === ds) return;
    (out[zone.id] || (out[zone.id] = {}))[m.num] = ds;
  }));
  return out;
}
// 새로 고른 날짜를 구역에 고정값으로 합친다(바뀐 구역만 새 객체). 바뀐 게 없으면 같은 배열을 돌려준다.
export function applyAutoShift(zones, add) {
  if (!add || !Object.keys(add).length) return zones;
  let changed = false;
  const next = zones.map(z => {
    const a = add[z.id];
    if (!a) return z;
    const sig = zoneAutoSig(z);
    const base = z.auto_shift && z.auto_shift.sig === sig ? (z.auto_shift.dates || {}) : {};
    changed = true;
    return { ...z, auto_shift: { sig, dates: { ...base, ...a } } };
  });
  return changed ? next : zones;
}

// 용수 구역(대분류 '용수', 소분류 포함)은 월별 모니터링 일정이 아니라 '용수모니터링 일정' 메뉴에서 보고 관리한다.
export const isWaterZone = (zone) => !!zone?.category && getMajorCat(zone.category) === '용수';

// 한 달의 모니터링 현황 목록 — 그 달에 측정일이 잡힌 회차 + 측정일은 다른 달이지만 그 달이 허용 기간(분기·반기·년 창) 안에 들어가는 회차.
// 달력의 '모니터링 N/M' 칩·현황 팝업과 대시보드의 월별 진행률이 같은 기준을 쓰도록 한곳에 둔다.
export function buildMonitorRows(scheduleByDate, zoneOrderRank, year, month) {
  const prefix = `${year}-${String(month).padStart(2, '0')}-`;
  const monthStart = new Date(year, month - 1, 1);
  const monthEnd = new Date(year, month, 0, 23, 59, 59);
  const rows = [];
  Object.entries(scheduleByDate).forEach(([ds, arr]) => {
    const inMonth = ds.startsWith(prefix);
    arr.forEach(({ zone, measurement }) => {
      if (inMonth) { rows.push({ ds, zone, measurement }); return; }
      if (!(measurement.spanMonths > 1)) return;
      const { min, max } = getDragBounds({ type: 'monthly', baseDate: measurement.baseDate, spanMonths: measurement.spanMonths });
      if (min <= monthEnd && max >= monthStart) rows.push({ ds, zone, measurement, carried: true });
    });
  });
  rows.sort((a, b) => a.ds.localeCompare(b.ds)
    || (zoneOrderRank[a.zone.id] ?? 1e9) - (zoneOrderRank[b.zone.id] ?? 1e9));
  return rows;
}

// 하루 일정을 버튼 목록으로: 구역(또는 임시일정) 하나가 측정 종류별로 나뉘고 측정포인트 수가 붙는다.
//   "AHU-31 부유균 21개,낙하균 21개" / "AHU-31 부유입자 55개" / "AHU-31 표면균 21개" / "005-B-05-2 부유균 3개" …
// 각 버튼 = { key, label, name, segs: [{ text, tone }], types, count }. segs의 tone은 달력의 포인트 칩 색과 같은 종류
// (float 부=파랑, fall 낙=주황, surface 표=초록, particle 입자=분홍, gas 질소=보라, comp 압축=노랑, water 용수=청록).
// 공조(소분류 포함)는 포인트가 없어도 항상 부유균,낙하균 / 부유입자 / 표면균 세 가지,
// 질소가스·압축공기는 항상 부유균 / 부유입자 두 가지(숫자는 같게), 그 밖의 분류는 포인트가 있는 종류만,
// 측정포인트가 하나도 없는 비공조 구역(예: 용수)은 이름만 있는 버튼 하나.
export function monitoringButtons(zoneOrTemp, extra = {}) {
  const z = zoneOrTemp;
  const name = extra.suffix ? `${z.name}${extra.suffix}` : z.name;
  const f = z.points_float || 0, l = z.points_fall || 0, p = z.points_particle || 0, sf = z.points_surface || 0;
  const major = z.category ? getMajorCat(z.category) : '';
  const isAir = major === '공조';
  const isGas = major === '질소가스' || major === '압축공기';
  const gasTone = major === '압축공기' ? 'comp' : 'gas';
  const seg = (text, n, tone) => ({ text: n > 0 ? `${text} ${n}개` : text, tone });
  const mk = (key, segs, types, count) => ({ key, name, segs, label: `${name} ${segs.map(x => x.text).join(',')}`, types, count });
  const out = [];
  if (isGas) {
    out.push(mk('air', [seg('부유균', f, gasTone)], ['부유균'], f));
    // 질소가스·압축공기는 부유균과 부유입자를 같은 지점에서 함께 측정하므로 두 버튼의 숫자는 항상 같다(달력의 질소·압축 칩과 같은 부유균 포인트 수 기준)
    out.push(mk('particle', [seg('부유입자', f, gasTone)], ['부유입자'], f));
    return out;
  }
  if (isAir || f > 0 || l > 0) {
    const segs = [];
    if (isAir || f > 0) segs.push(seg('부유균', f, 'float'));
    if (isAir || l > 0) segs.push(seg('낙하균', l, 'fall'));
    out.push(mk('air', segs, segs.map(x => x.text.split(' ')[0]), f + l));
  }
  if (isAir || p > 0) out.push(mk('particle', [seg('부유입자', p, 'particle')], ['부유입자'], p));
  if (isAir || sf > 0) out.push(mk('surface', [seg('표면균', sf, 'surface')], ['표면균'], sf));
  if (out.length === 0) out.push({ key: 'name', name, segs: [], label: name, types: [], count: 0, tone: major === '용수' ? 'water' : 'name' });
  return out;
}
