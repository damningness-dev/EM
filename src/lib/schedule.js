import { addDays, addMonths, addYears, startOfWeek, endOfWeek, startOfMonth, endOfMonth, format } from 'date-fns';
import { lunarToSolar } from './lunar';

// Grade progression order: P1 → P2 → P3 → 유지관리
export const NEXT_GRADE = { P1: 'P2', P2: 'P3', P3: '유지관리' };

// Higher = more frequent (used to determine group master zone)
export const GRADE_PRIORITY = { P1: 4, P2: 3, P3: 2, '유지관리': 1 };

export const NTH_LABEL = ['', '1', '2', '3', '4', '마지막'];
export const DOW_LABEL = ['일', '월', '화', '수', '목', '금', '토'];

function getNthWeekdayOfMonth(year, month, nth, dow) {
  // nth: 1-4 or 5 (last), dow: 0=Sun...6=Sat
  const firstDow = new Date(year, month - 1, 1).getDay();
  let day = 1 + ((dow - firstDow + 7) % 7);
  const daysInMonth = new Date(year, month, 0).getDate();
  if (nth === 5) {
    while (day + 7 <= daysInMonth) day += 7;
  } else {
    day += (nth - 1) * 7;
    if (day > daysInMonth) day -= 7;
  }
  return new Date(year, month - 1, day);
}

// 월 기반 측정의 이동 가능 창. 분기(3)·반기(6)·년(12)은 달력 경계에 맞춘다.
//  - 분기: 1~3, 4~6, 7~9, 10~12월 / 반기: 1~6, 7~12월 / 년: 1~12월
//  - 그 외(월 간격 N)는 시작월부터 롤링 span개월
function monthSpanWindow(baseDate, spanMonths) {
  const span = Math.max(1, spanMonths || 1);
  const y = baseDate.getFullYear(), m = baseDate.getMonth();
  let start;
  if (span === 3) start = Math.floor(m / 3) * 3;
  else if (span === 6) start = m < 6 ? 0 : 6;
  else if (span === 12) start = 0;
  else return { min: startOfMonth(baseDate), max: endOfMonth(addMonths(baseDate, span - 1)) };
  return { min: new Date(y, start, 1), max: endOfMonth(new Date(y, start + span - 1, 1)) };
}

function isOverrideValid(overrideDate, baseDate, type, spanMonths = 1, holidayMap = {}) {
  if (type === 'daily' || type === 'weekly' || type === 'biweekly' || type === 'monthly' || type === 'quarterly') {
    const { min, max } = getDragBounds({ type, baseDate, spanMonths }, holidayMap);
    return overrideDate >= min && overrideDate <= max;
  }
  return false;
}

// 카테고리·등급별 기본 측정주기 (사용자가 설정에서 변경 가능)
// phase: { durationValue, durationUnit: 'day'|'week'|'month'|'year', unit: 'day'|'week'|'month', interval, count(자동계산) }
//   "durationValue durationUnit 동안 interval unit 간격으로" → count회 자동 산출
export const DEFAULT_SCHEDULE_SPECS = {
  '공조': {
    'P1':     [{ durationValue: 7,  durationUnit: 'day',   unit: 'day',   interval: 1, count: 7 }],
    'P2':     [{ durationValue: 4,  durationUnit: 'week',  unit: 'week',  interval: 1, count: 4 },
               { durationValue: 12, durationUnit: 'week',  unit: 'week',  interval: 2, count: 6 }],
    'P3':     [{ durationValue: 12, durationUnit: 'month', unit: 'month', interval: 1, count: 12 }],
    '유지관리': [{ durationValue: 36, durationUnit: 'month', unit: 'month', interval: 1, count: 36 }],
  },
  '압축공기': {
    'P1':     [{ durationValue: 7,  durationUnit: 'day',   unit: 'day',   interval: 1, count: 7 }],
    'P2':     [{ durationValue: 26, durationUnit: 'week',  unit: 'week',  interval: 2, count: 13 }],
    'P3':     [{ durationValue: 12, durationUnit: 'month', unit: 'month', interval: 1, count: 12 }],
    '유지관리': [{ durationValue: 36, durationUnit: 'month', unit: 'month', interval: 3, count: 12 }],
  },
  '질소가스': {
    'P1':     [{ durationValue: 7,  durationUnit: 'day',   unit: 'day',   interval: 1, count: 7 }],
    'P2':     [{ durationValue: 26, durationUnit: 'week',  unit: 'week',  interval: 2, count: 13 }],
    'P3':     [{ durationValue: 12, durationUnit: 'month', unit: 'month', interval: 1, count: 12 }],
    '유지관리': [{ durationValue: 36, durationUnit: 'month', unit: 'month', interval: 3, count: 12 }],
  },
  '용수': {
    'P1':     [{ durationValue: 7,  durationUnit: 'day',   unit: 'day',   interval: 1, count: 7 }],
    'P2':     [{ durationValue: 26, durationUnit: 'week',  unit: 'week',  interval: 2, count: 13 }],
    'P3':     [{ durationValue: 12, durationUnit: 'month', unit: 'month', interval: 1, count: 12 }],
    '유지관리': [{ durationValue: 36, durationUnit: 'month', unit: 'month', interval: 3, count: 12 }],
  },
};

// 대분류(고정 4종). 사용자가 추가하는 소분류는 __major로 소속 대분류를 가리킨다.
export const MAJOR_CATS = ['공조', '압축공기', '질소가스', '용수'];

// 분류의 대분류를 반환 (대분류면 자신, 소분류면 __major, 없으면 자신)
export function getMajorCat(cat, cfg) {
  if (MAJOR_CATS.includes(cat)) return cat;
  const c = (cfg || getScheduleConfig())[cat];
  return (c && c.__major) || cat;
}

// 측정주기 단위 → 일수 환산(횟수 자동 계산용; 월/분기/반기/년은 평균값)
export const UNIT_DAYS = { day: 1, week: 7, month: 365.25 / 12, quarter: 365.25 / 4, half: 365.25 / 2, year: 365.25 };

// 월 기반 간격 단위 → 개월 수 (분기=3, 반기=6, 년=12)
export const MONTHS_PER_UNIT = { month: 1, quarter: 3, half: 6, year: 12 };

// 기간/간격으로부터 측정 횟수 자동 계산
export function computePhaseCount(durationValue, durationUnit, interval, unit) {
  const durDays = (Number(durationValue) || 0) * (UNIT_DAYS[durationUnit] || 1);
  const intDays = (Number(interval) || 1) * (UNIT_DAYS[unit] || 1);
  if (intDays <= 0) return 1;
  return Math.max(1, Math.round(durDays / intDays));
}

// 구형/신형 phase 데이터를 계산용 { count, unit, interval }로 정규화
function normalizePhase(p) {
  // 1) unit/interval 결정
  let unit, interval;
  if (p.unit) {
    unit = p.unit;
    interval = p.interval ?? 1;
  } else {
    switch (p.type) {
      case 'daily':     unit = 'day';   interval = 1; break;
      case 'weekly':    unit = 'week';  interval = 1; break;
      case 'biweekly':  unit = 'week';  interval = 2; break;
      case 'monthly':   unit = 'month'; interval = 1; break;
      case 'quarterly': unit = 'month'; interval = 3; break;
      default:
        if (p.intervalDays && p.intervalDays % 7 === 0) { unit = 'week'; interval = p.intervalDays / 7; }
        else { unit = 'day'; interval = p.intervalDays ?? 1; }
    }
  }
  // 2) count: 기간 정보가 있으면 자동 계산, 없으면 저장된 count
  const count = (p.durationValue != null && p.durationUnit)
    ? computePhaseCount(p.durationValue, p.durationUnit, interval, unit)
    : (p.count || 1);
  return { count, unit, interval };
}

// unit → getDragBounds/isOverrideValid에 전달할 legacy type 문자열
function unitToType(unit) {
  if (MONTHS_PER_UNIT[unit]) return 'monthly'; // month/quarter/half/year → 월 단위 취급
  if (unit === 'week')  return 'weekly';
  return 'daily';
}

// 모듈 레벨 설정 저장소 — 앱 시작 시 setScheduleConfig로 주입
let SCHEDULE_CONFIG = null;

export function setScheduleConfig(cfg) {
  SCHEDULE_CONFIG = cfg && typeof cfg === 'object' ? cfg : null;
}

export function getScheduleConfig() {
  return SCHEDULE_CONFIG || DEFAULT_SCHEDULE_SPECS;
}

// 구역 하나에 쓸 측정주기 — 구역에 따로 정한 주기(custom_spec: [{ unit, interval, count }])가 있으면 그것, 없으면 분류·등급의 기본 주기
export function zoneSpec(zone) {
  if (Array.isArray(zone?.custom_spec) && zone.custom_spec.length) return zone.custom_spec;
  return getScheduleSpec(zone?.category, zone?.grade);
}

export function getScheduleSpec(category, grade) {
  const cfg = getScheduleConfig();
  const catCfg = cfg[category] || DEFAULT_SCHEDULE_SPECS[category];
  if (!catCfg) return null;
  const spec = catCfg[grade] || DEFAULT_SCHEDULE_SPECS[category]?.[grade];
  if (!spec || !spec.length) return null;
  return spec;
}

// A working day = weekday (Mon–Fri) that is not a registered holiday.
// allowWeekend: P1(일간)처럼 주말 허용 / allowHoliday: 공휴일 허용.
// '일정비우기'(수동 차단)는 항상 회피한다.
export function isWorkingDay(date, holidayMap = {}, allowWeekend = false, allowHoliday = false) {
  const dow = date.getDay();
  if (!allowWeekend && (dow === 0 || dow === 6)) return false;
  const h = holidayMap[format(date, 'yyyy-MM-dd')];
  if (h) {
    if (h === '일정비우기') return false;
    if (!allowHoliday) return false;
  }
  return true;
}

// If date falls on a weekend/holiday, shift to the nearest working day within
// the measurement cycle window — backward first (Sat→Fri→Thu...), then forward.
function adjustToWorkingDay(date, bounds, holidayMap, allowWeekend = false, allowHoliday = false) {
  if (isWorkingDay(date, holidayMap, allowWeekend, allowHoliday)) return date;
  let d = addDays(date, -1);
  while (d >= bounds.min) {
    if (isWorkingDay(d, holidayMap, allowWeekend, allowHoliday)) return d;
    d = addDays(d, -1);
  }
  d = addDays(date, 1);
  while (d <= bounds.max) {
    if (isWorkingDay(d, holidayMap, allowWeekend, allowHoliday)) return d;
    d = addDays(d, 1);
  }
  return date;
}

// 휴일·주말에 걸린 측정을 옮길 날 고르기 — 측정주기 창(bounds) 안의 근무일 중
//   1) 같은 그룹(일정 관리의 폴더) 구역이 이미 많이 잡힌 날(그룹끼리 묶이게) → 2) 전체 일정이 가장 적은 날 →
//   3) 원래 날짜에 가까운 날 → 4) 앞쪽 날. 같은 구역(이름)이 이미 쓴 날(used)과 앞 회차 이전(after)은 피한다.
function pickLeastBusyWorkingDay(base, bounds, holidayMap, allowWeekend, allowHoliday, load, used, after, groupLoad = null) {
  let best = null, bestKey = null;
  for (let d = new Date(bounds.min); d <= bounds.max; d = addDays(d, 1)) {
    if (!isWorkingDay(d, holidayMap, allowWeekend, allowHoliday)) continue;
    if (after && d <= after) continue;
    const ds = format(d, 'yyyy-MM-dd');
    if (used && used.has(ds)) continue;
    const key = [-(groupLoad?.[ds] || 0), load[ds] || 0, Math.abs(Math.round((d - base) / 86400000)), d < base ? 0 : 1];
    let better = !bestKey;
    for (let i = 0; !better && i < key.length; i++) { if (key[i] !== bestKey[i]) { better = key[i] < bestKey[i]; break; } }
    if (better) { best = new Date(d); bestKey = key; }
  }
  return best;
}

// holidayMap: 근무일 판정용 (공휴일 + 일정비우기)
// usedDates: 같은 날 중복을 막기 위해 이미 사용한 날짜('yyyy-MM-dd') Set.
//   null이면 이 구역만의 새 Set을 쓴다. 여러 구역(같은 구역명의 P1/P2/P3…)의
//   중복까지 막으려면 호출측에서 공유 Set을 넘긴다.
// balance(선택): { load: { 'yyyy-MM-dd': n }, groupLoad: { 그룹id: { 'yyyy-MM-dd': n } }, groupId } — 주면 휴일·주말에 걸린 측정을
//   '바로 전 근무일' 대신 측정주기 창 안에서 같은 그룹이 있는 날 → 일정이 가장 적은 근무일로 옮기고, 옮긴 만큼 개수에 더한다.
// 휴일·주말 때문에 옮겨 둔 날짜를 고정해 두는 값(zone.auto_shift = { sig, dates: { 회차: 'yyyy-MM-dd' } })의 기준.
// 시작일·시작 회차·등급·분류·요일/날짜 규칙이 바뀌면 sig가 달라져 고정값을 버리고 규칙대로 다시 고른다.
export function zoneAutoSig(zone) {
  return [zone.schedule_start || '', zone.start_num || 1, zone.grade || '', zone.category || '',
    JSON.stringify(zone.monthly_weekday_rule || null), JSON.stringify(zone.monthly_day_rule || null), JSON.stringify(zone.custom_spec || null)].join('|');
}

// 시작일·시작 회차·규칙 등을 바꿀 때 완료한 측정을 '날짜' 기준으로 새 회차에 다시 맞춘다.
//  - 완료한 측정은 그 날에 그대로 두고(done_pins), 새 일정에서 그 날짜가 속한 주기 창(같은 주/달/분기…)의 회차 번호를 받는다
//    → 같은 주기 안에 완료 일정과 새 일정이 겹쳐 나오지 않는다.
//  - 새 일정의 어느 주기에도 들지 않는 완료(새 시작일보다 앞 등)는 새 첫 회차 앞 번호를 날짜순으로 받는다.
// 돌려주는 값: { pins: { 새회차: 'yyyy-MM-dd' }, map: { 예전회차: 새회차 } }
export function remapDoneForReschedule(prevZone, nextZone, doneNums, holidayMap = {}) {
  const ymd = (d) => format(d, 'yyyy-MM-dd');
  let prevMs;
  try { prevMs = calcMeasurements(prevZone, holidayMap); } catch { return { pins: {}, map: {}, zone: nextZone }; }
  const inPrev = new Set(prevMs.map(m => m.num));
  const done = prevMs.filter(m => doneNums.has(m.num)).map(m => ({ old: m.num, date: m.date })).sort((a, b) => a.date - b.date);
  if (!done.length) return { pins: {}, map: {}, zone: nextZone };
  // 지금 일정에 보이지 않는 완료 기록(예전 시작 회차 앞 등)의 번호는 건드리지도, 다른 완료가 차지하지도 않게 비워 둔다
  const reserved = new Set([...doneNums].filter(n => !inPrev.has(n)));
  let zone = { ...nextZone }; delete zone.done_pins;
  const total = (() => { try { return totalCount(zone); } catch { return 0; } })();
  for (let attempt = 0; attempt < 2; attempt++) {
    let nextMs = [];
    try { nextMs = calcMeasurements(zone, holidayMap); } catch { /* ignore */ }
    const taken = new Set(reserved), pins = {}, map = {}, rest = [];
    // ① 새 일정에서 그 날짜가 속한 주기 창(같은 주/달/분기…)의 회차 — 가장 가까운 것
    for (const d of done) {
      let best = null, bestDist = Infinity;
      for (const m of nextMs) {
        if (taken.has(m.num)) continue;
        const b = getDragBounds(m, holidayMap);
        if (d.date < b.min || d.date > b.max) continue;
        const dist = Math.abs(d.date - m.date);
        if (dist < bestDist) { best = m; bestDist = dist; }
      }
      if (best) { taken.add(best.num); pins[best.num] = ymd(d.date); map[d.old] = best.num; } else rest.push(d);
    }
    // ② 새 첫 측정보다 앞선 완료 → 첫 회차 앞 번호(날짜순). 번호가 모자라면 시작 회차를 그만큼 뒤로 미뤄 다시 계산
    const firstNum = nextMs.length ? nextMs[0].num : (parseInt(zone.start_num) || 1);
    const firstDate = nextMs.length ? nextMs[0].date : null;
    const before = rest.filter(d => firstDate && d.date < firstDate);
    const freeBelow = Array.from({ length: Math.max(0, firstNum - 1) }, (_, i) => i + 1).filter(n => !taken.has(n));
    if (before.length > freeBelow.length && attempt === 0) {
      const sn = Math.min(Math.max(1, total || 999), (parseInt(zone.start_num) || 1) + (before.length - freeBelow.length));
      zone = { ...zone, start_num: sn };
      continue;
    }
    const sortedBefore = [...before].sort((a, b) => b.date - a.date); // 최근 것부터 첫 회차 바로 앞 번호
    const desc = [...freeBelow].sort((a, b) => b - a);
    sortedBefore.forEach((d, i) => { const n = desc[i]; if (n) { taken.add(n); pins[n] = ymd(d.date); map[d.old] = n; } });
    // ③ 나머지 → 날짜가 가장 가까운 남은 회차, 그것도 없으면 원래 번호(비어 있을 때)
    rest.filter(d => !(d.old in map)).forEach(d => {
      let best = null, bestDist = Infinity;
      for (const m of nextMs) { if (taken.has(m.num)) continue; const dist = Math.abs(d.date - m.date); if (dist < bestDist) { best = m; bestDist = dist; } }
      const n = best ? best.num : (!taken.has(d.old) ? d.old : null);
      if (n != null) { taken.add(n); pins[n] = ymd(d.date); map[d.old] = n; }
    });
    return { pins, map, zone };
  }
  return { pins: {}, map: {}, zone };
}

// 날짜 계산에 쓰이는 값이 바뀌었는지 비교하는 기준(완료 회차 고정 판단용)
export function zoneScheduleKey(zone) {
  return [zoneAutoSig(zone), JSON.stringify(zone.schedule_overrides || {}), zone.closed_at || ''].join('#');
}

export function calcMeasurements(zone, holidayMap = {}, usedDates = null, balance = null) {
  const loadMap = balance?.load || null;
  const gLoad = balance?.groupId != null ? (balance.groupLoad[balance.groupId] || (balance.groupLoad[balance.groupId] = {})) : null;
  if (!zone.schedule_start) return [];
  const spec = zoneSpec(zone);
  if (!spec) return [];

  const overrides = zone.schedule_overrides || {};
  // 완료한 회차의 고정 날짜(zone.done_pins = { 회차: 'yyyy-MM-dd' }) — 시작일·규칙을 바꿔도 이미 측정한 날은 그대로 둔다
  const donePins = zone.done_pins || {};
  // 고정해 둔 휴일 이동 날짜 — 다른 일정을 손으로 옮겨도 이 날짜는 그대로 둔다(최적화·새 일정 때만 다시 고름)
  const autoDates = zone.auto_shift && zone.auto_shift.sig === zoneAutoSig(zone) ? (zone.auto_shift.dates || {}) : {};
  const weekdayRule = zone.monthly_weekday_rule || null;
  // 매월 N일 규칙(monthly_day_rule: { day: 1~31 | 'last' }) — 월 단위 측정을 그 달의 N일(없는 날이면 말일)에 둔다
  const dayRule = zone.monthly_day_rule || null;
  // 마감일(zone.closed_at, 'yyyy-MM-dd'): 마감일까지의 지나간 측정은 그대로 두고, 그 뒤의 앞으로 일정은 만들지 않는다.
  const closedAt = zone.closed_at || null;
  const measurements = [];
  // 같은 구역(또는 같은 구역명)의 측정이 같은 날에 겹치지 않도록 사용한 날짜를 추적.
  const used = usedDates || new Set();
  const normSpec = spec.map(normalizePhase);
  const total = normSpec.reduce((s, p) => s + p.count, 0);

  // 시작 회차: 입력한 시작일을 몇 번째 측정으로 볼지 (기본 1).
  // 예) 총 12회 중 start_num=5 → 시작일이 5번째 측정, 이후 5~12회차만 배치.
  const startNum = Math.max(1, Math.min(total, parseInt(zone.start_num) || 1));
  // startNum이 속한 구간(phase)과 구간 내 위치를 찾는다.
  let acc = 0, startPhaseIdx = 0, startIWithin = 0;
  for (let p = 0; p < normSpec.length; p++) {
    if (startNum <= acc + normSpec[p].count) { startPhaseIdx = p; startIWithin = startNum - acc - 1; break; }
    acc += normSpec[p].count;
  }

  let num = startNum;
  let baseDate = new Date(zone.schedule_start + 'T00:00:00');
  let lastBaseDate = null;
  let prevScheduled = null; // 직전 회차의 실제 배치일 (순서 유지용)

  // 시작 회차보다 앞선 회차라도 완료해서 고정해 둔 날짜(done_pins)가 있으면 그 날에 그대로 보여 준다
  // (예: 시작일을 바꾸며 '6회차부터'로 정해도, 이미 완료한 1~5회차는 측정했던 날에 남는다)
  if (startNum > 1 && Object.keys(donePins).length) {
    let acc2 = 0;
    for (let p = 0; p < normSpec.length && acc2 < startNum - 1; p++) {
      const ph = normSpec[p];
      const ptype0 = unitToType(ph.unit);
      const span0 = MONTHS_PER_UNIT[ph.unit] ? ph.interval * MONTHS_PER_UNIT[ph.unit] : 1;
      for (let i = 0; i < ph.count && acc2 + i + 1 < startNum; i++) {
        const n0 = acc2 + i + 1;
        const pd = donePins[String(n0)] ? new Date(donePins[String(n0)] + 'T00:00:00') : null;
        if (!pd || isNaN(pd)) continue;
        if (closedAt && format(pd, 'yyyy-MM-dd') > closedAt) continue;
        used.add(format(pd, 'yyyy-MM-dd'));
        if (!prevScheduled || pd > prevScheduled) prevScheduled = pd;
        measurements.push({ num: n0, date: pd, baseDate: pd, type: ptype0, spanMonths: span0, isFirst: false, isLast: n0 === total, shifted: false, auto: null, pinned: true });
      }
      acc2 += ph.count;
    }
  }

  for (let phaseIdx = startPhaseIdx; phaseIdx < normSpec.length; phaseIdx++) {
    const phase = normSpec[phaseIdx];
    const ptype = unitToType(phase.unit);
    // 월 기반 측정의 이동 가능 범위(개월). 분기=3, 반기=6, 년=12, 월×간격 등.
    // 이 값만큼 이동 범위가 넓어져 해당 분기/반기 내 다른 달로도 옮길 수 있다.
    const spanMonths = MONTHS_PER_UNIT[phase.unit] ? phase.interval * MONTHS_PER_UNIT[phase.unit] : 1;
    // P1(일간) 측정은 주말·공휴일도 포함 (연속 측정이 막혀 밀리지 않도록; 일정비우기만 회피)
    const dailyMode = phase.unit === 'day';
    const allowWeekend = dailyMode, allowHoliday = dailyMode;

    // Phase transition: advance baseDate by new phase's interval after last measurement.
    // (처음 처리하는 구간은 시작일이 곧 baseDate이므로 이동하지 않는다)
    if (phaseIdx > startPhaseIdx && lastBaseDate !== null) {
      if (MONTHS_PER_UNIT[phase.unit]) baseDate = addMonths(lastBaseDate, phase.interval * MONTHS_PER_UNIT[phase.unit]);
      else if (phase.unit === 'week') baseDate = addDays(lastBaseDate, phase.interval * 7);
      else baseDate = addDays(lastBaseDate, phase.interval);
    }

    for (let i = phaseIdx === startPhaseIdx ? startIWithin : 0; i < phase.count; i++) {
      // Apply weekday rule for month-based measurements
      let effectiveBaseDate = new Date(baseDate);
      if (MONTHS_PER_UNIT[phase.unit] && dayRule) {
        const y = baseDate.getFullYear(), mo = baseDate.getMonth();
        const last = new Date(y, mo + 1, 0).getDate();
        effectiveBaseDate = new Date(y, mo, dayRule.day === 'last' ? last : Math.min(last, Math.max(1, parseInt(dayRule.day) || 1)));
      } else if (MONTHS_PER_UNIT[phase.unit] && weekdayRule && !weekdayRule.nth) {
        // 몇 번째 주는 정하지 않고 요일만: 원래 날짜에서 가장 가까운 그 요일(같은 달 안에서, 같으면 뒤쪽)
        const want = weekdayRule.dow, mo = baseDate.getMonth();
        const fwd = (want - baseDate.getDay() + 7) % 7, back = (baseDate.getDay() - want + 7) % 7;
        const f = addDays(baseDate, fwd), b = addDays(baseDate, -back);
        const fOk = f.getMonth() === mo, bOk = b.getMonth() === mo;
        effectiveBaseDate = fOk && (!bOk || fwd <= back) ? f : bOk ? b : f;
      } else if (MONTHS_PER_UNIT[phase.unit] && weekdayRule) {
        effectiveBaseDate = getNthWeekdayOfMonth(
          baseDate.getFullYear(), baseDate.getMonth() + 1,
          weekdayRule.nth, weekdayRule.dow
        );
      }

      const key = String(num);
      const rawOverride = overrides[key] ? new Date(overrides[key] + 'T00:00:00') : null;
      const hasValidOverride = rawOverride && isOverrideValid(rawOverride, effectiveBaseDate, ptype, spanMonths, holidayMap);
      let scheduledDate;
      let shifted = false; // 원래 날짜가 휴일·주말이라 다른 날로 옮겼는지
      let auto = null; // 'frozen' 고정해 둔 날짜 사용 / 'new' 이번에 새로 고른 날짜(고정 대상)
      const pinDate = donePins[key] ? new Date(donePins[key] + 'T00:00:00') : null;
      const pinned = !!pinDate && !isNaN(pinDate);
      if (pinned) {
        scheduledDate = pinDate;
      } else if (hasValidOverride) {
        scheduledDate = rawOverride;
      } else {
        const bounds = getDragBounds({ type: ptype, baseDate: effectiveBaseDate, spanMonths }, holidayMap);
        shifted = !isWorkingDay(effectiveBaseDate, holidayMap, allowWeekend, allowHoliday);
        let frozen = null;
        if (shifted && autoDates[key]) {
          const fd = new Date(autoDates[key] + 'T00:00:00');
          if (!isNaN(fd) && fd >= bounds.min && fd <= bounds.max && isWorkingDay(fd, holidayMap, allowWeekend, allowHoliday)
            && !(prevScheduled && fd <= prevScheduled) && !used.has(autoDates[key])) frozen = fd;
        }
        if (frozen) { scheduledDate = frozen; auto = 'frozen'; }
        else {
          const balanced = shifted && loadMap ? pickLeastBusyWorkingDay(effectiveBaseDate, bounds, holidayMap, allowWeekend, allowHoliday, loadMap, used, prevScheduled, gLoad) : null;
          scheduledDate = balanced || adjustToWorkingDay(effectiveBaseDate, bounds, holidayMap, allowWeekend, allowHoliday);
          if (shifted) auto = 'new';
        }
      }
      // 순서·중복 보정은 수동으로 옮겨둔 회차(override)에도 똑같이 적용한다.
      // 예전에는 override면 그 날짜를 그대로 썼는데, 앞 회차를 뒤로 미뤘을 때
      // 뒤 회차에 남아 있던 예전 수동 이동이 그대로 살아나 같은 날에 두 회차가
      // 겹쳐 보였다(P1 일정 겹침). 아래 보정은 저장된 override 값을 바꾸지 않고
      // 표시되는 날짜만 미루므로, 앞 회차를 되돌리면 원래 자리로 돌아온다.
      // 순서 유지: 앞 회차보다 늦어야 한다 (앞 회차가 뒤로 밀리면 함께 밀림)
      if (!pinned && prevScheduled && scheduledDate <= prevScheduled) {
        scheduledDate = addDays(prevScheduled, 1);
        while (!isWorkingDay(scheduledDate, holidayMap, allowWeekend, allowHoliday)) scheduledDate = addDays(scheduledDate, 1);
      }
      // 같은 구역의 앞선 일정이 이미 이 날을 차지했다면 다음 배치 가능일로 밀어낸다.
      while (!pinned && used.has(format(scheduledDate, 'yyyy-MM-dd'))) {
        scheduledDate = addDays(scheduledDate, 1);
        while (!isWorkingDay(scheduledDate, holidayMap, allowWeekend, allowHoliday)) scheduledDate = addDays(scheduledDate, 1);
      }
      // 회차는 날짜순으로 이어지므로 마감일을 넘는 첫 회차부터는 전부 앞으로 일정 — 여기서 멈춘다
      // (이 날짜를 사용한 것으로 표시하지도 않아, 같은 구역명의 다른 일정이 그 날을 쓸 수 있다).
      if (closedAt && format(scheduledDate, 'yyyy-MM-dd') > closedAt) return measurements;
      used.add(format(scheduledDate, 'yyyy-MM-dd'));
      if (loadMap && shifted && auto === 'new') { const k = format(scheduledDate, 'yyyy-MM-dd'); loadMap[k] = (loadMap[k] || 0) + 1; if (gLoad) gLoad[k] = (gLoad[k] || 0) + 1; }
      prevScheduled = scheduledDate;

      lastBaseDate = new Date(baseDate);
      measurements.push({
        num,
        date: scheduledDate,
        baseDate: effectiveBaseDate,
        type: ptype,
        spanMonths,
        isFirst: num === startNum,
        isLast: num === total,
        shifted,
        auto,
        pinned,
      });
      num++;

      if (MONTHS_PER_UNIT[phase.unit]) {
        baseDate = addMonths(baseDate, phase.interval * MONTHS_PER_UNIT[phase.unit]);
      } else if (phase.unit === 'week') {
        baseDate = addDays(baseDate, phase.interval * 7);
      } else {
        // 일간: 주말 건너뛰지 않고 그대로 간격만큼 진행 (P1 주말 포함)
        baseDate = addDays(baseDate, phase.interval);
      }
    }
  }

  return measurements;
}

// 종료예정일 = 마지막 회차가 실제로 배치된 날. 예전에는 계산상 기준일(baseDate)을
// 썼는데, 그러면 회차를 손으로 뒤로 옮겨도 종료예정일이 그대로여서 실제 일정보다
// 앞당겨 보였다. 공휴일 맵을 넘기면 달력과 완전히 같은 날짜가 나온다.
export function calcEndDate(zone, holidayMap = {}) {
  const ms = calcMeasurements(zone, holidayMap);
  // 마감된 구역의 종료일은 실제로 남은 마지막 측정일(없으면 마감일)이다.
  if (zone.closed_at) return ms.length ? ms[ms.length - 1].date : new Date(zone.closed_at + 'T00:00:00');
  if (ms.length) return ms[ms.length - 1].date;
  if (zone.grade === '유지관리' && zone.schedule_start) {
    return addYears(new Date(zone.schedule_start + 'T00:00:00'), 3);
  }
  return null;
}

export function totalCount(zone) {
  const spec = zoneSpec(zone);
  if (!spec) return 0;
  return spec.reduce((sum, p) => sum + normalizePhase(p).count, 0);
}

// 두 zones 스냅샷을 비교해 사람이 읽을 수 있는 일정 변경 내역을 만든다.
// (공유 동기화로 다른 PC의 변경사항을 받았을 때 "무엇이 바뀌었는지" 표시하기 위함)
export function diffZoneSchedules(oldZones, newZones) {
  const msgs = [];
  const oldById = new Map((oldZones || []).map(z => [String(z.id), z]));
  (newZones || []).forEach(nz => {
    const oz = oldById.get(String(nz.id));
    if (!oz) return; // 새로 생긴 구역은 비교 대상에서 제외
    const label = `${nz.name}[${nz.grade}]`;
    if ((oz.schedule_start || '') !== (nz.schedule_start || '')) {
      msgs.push(`시작일 변경: ${label} ${oz.schedule_start || '?'} → ${nz.schedule_start || '?'} (이후 일정 재배치)`);
    }
    const oOv = oz.schedule_overrides || {};
    const nOv = nz.schedule_overrides || {};
    const keys = new Set([...Object.keys(oOv), ...Object.keys(nOv)]);
    keys.forEach(k => {
      if (oOv[k] === nOv[k]) return;
      if (nOv[k] === undefined) msgs.push(`${label} ${k}회차: ${oOv[k]} → 자동 재배치`);
      else msgs.push(`${label} ${k}회차: ${oOv[k] || '?'} → ${nOv[k]}`);
    });
  });
  return msgs;
}

// P1(일간) 이동 제한 창의 기준 작업일 수 — 주말/공휴일은 세지 않고, 그만큼 창을 늘린다.
const DAILY_BOUND_WORKDAYS = 7;

export function getDragBounds(measurement, holidayMap = {}) {
  const { type, baseDate, spanMonths } = measurement;

  if (type === 'daily') {
    // 작업일(평일·비공휴일) 기준 7일 창. 창 안에 주말/공휴일이 끼면 그 일수만큼
    // 최대 이동일을 뒤로 늘려, 실제 사용 가능한 작업일 수는 항상 7일을 유지한다.
    const min = startOfWeek(baseDate, { weekStartsOn: 1 });
    let max = min;
    let workdays = 0;
    let d = new Date(min);
    while (workdays < DAILY_BOUND_WORKDAYS) {
      if (isWorkingDay(d, holidayMap, false, false)) workdays++;
      max = d;
      if (workdays < DAILY_BOUND_WORKDAYS) d = addDays(d, 1);
    }
    return { min, max };
  }
  if (type === 'weekly' || type === 'biweekly') {
    return {
      min: startOfWeek(baseDate, { weekStartsOn: 1 }),
      max: endOfWeek(baseDate, { weekStartsOn: 1 }),
    };
  }
  if (type === 'monthly' || type === 'quarterly') {
    // 월은 해당 월, 분기/반기/년은 달력 경계에 맞춘 창 (그 밖으로 이동 시 오류)
    return monthSpanWindow(baseDate, spanMonths);
  }
  return { min: baseDate, max: baseDate };
}

// 일정그룹 정렬: 측정주기가 짧은(잦은) 구역을 기준으로, 주기가 긴 구역의
// 측정일을 겹치는 날짜로 스냅한다. 각 구역은 자기 측정주기 창을 벗어나지 않는다.
// 예) 그룹에 P1·P2 → P2를 P1 측정일에 맞춤 / P2·P3 → P3를 P2 측정일에 맞춤
// 반환: [{ zoneId, schedule_overrides }] (변경된 구역만)
export function alignGroupSchedules(groupZones, holidayMap = {}) {
  const ordered = groupZones
    .filter(z => z.schedule_start)
    .slice()
    .sort((a, b) => (GRADE_PRIORITY[b.grade] || 0) - (GRADE_PRIORITY[a.grade] || 0));
  if (ordered.length < 2) return [];

  const results = [];
  // 마스터(가장 잦은 구역)의 실제 측정일
  let masterDates = calcMeasurements(ordered[0], holidayMap).map(m => m.date);

  for (let i = 1; i < ordered.length; i++) {
    const zone = ordered[i];
    const overrides = { ...(zone.schedule_overrides || {}) };
    const ms = calcMeasurements(zone, holidayMap);
    let changed = false;
    for (const m of ms) {
      const bounds = getDragBounds(m, holidayMap);
      // 마스터 측정일 중 이 측정의 허용 창(window) 안에 있는 날짜
      const candidates = masterDates.filter(d => d >= bounds.min && d <= bounds.max);
      if (candidates.length) {
        candidates.sort((a, b) => Math.abs(a - m.baseDate) - Math.abs(b - m.baseDate));
        const snapped = format(candidates[0], 'yyyy-MM-dd');
        if (overrides[String(m.num)] !== snapped) { overrides[String(m.num)] = snapped; changed = true; }
      }
    }
    const aligned = { ...zone, schedule_overrides: overrides };
    if (changed) results.push({ zoneId: zone.id, schedule_overrides: overrides });
    // 다음 구역은 이미 정렬된 이 구역의 측정일 기준으로 맞춘다 (P3→P2→P1 연쇄)
    masterDates = calcMeasurements(aligned, holidayMap).map(m => m.date);
  }
  return results;
}

function sumPoints(item) {
  return (item.points_surface || 0) + (item.points_float || 0)
       + (item.points_fall || 0) + (item.points_particle || 0);
}

const COMBINED_MAJORS = ['질소가스', '압축공기'];
// 통합 측정(부유/낙하/표면/부유입자 → 하나) 대상인지 — 대분류가 질소가스/압축공기면 참
export function isCombinedCat(cat, cfg) {
  return COMBINED_MAJORS.includes(getMajorCat(cat, cfg));
}
const COMBINED_CATS = { includes: (c) => isCombinedCat(c) };

// Re-balance a single month's measurements per-type per-category.
// capacities = { surface, float, fall, particle, combined }
// - surface/float/fall/particle: daily cap per type, evaluated PER CATEGORY
// - combined: daily total cap for 질소가스+압축공기 together
// Returns { [zoneId]: { [num]: 'yyyy-MM-dd' } } of new overrides to persist.
export function optimizeMonthSchedule({ zones, tempSchedules = [], completions = new Set(), year, month, capacities, holidayMap = {}, namedGroups = [] }) {
  const prefix = `${year}-${String(month).padStart(2, '0')}-`;
  const TYPES = ['surface', 'float', 'fall', 'particle'];

  const events = [];
  zones.forEach(zone => {
    if (!zone.schedule_start) return;
    // 질소가스·압축공기는 통합 측정값(points_float) 하나만 사용한다.
    // (구형 데이터에 남아있는 낙하/표면/부유입자 값을 합산하지 않도록)
    const combined = COMBINED_CATS.includes(zone.category);
    const pts = combined ? {
      surface: 0, float: zone.points_float || 0, fall: 0, particle: 0,
    } : {
      surface: zone.points_surface || 0,
      float:   zone.points_float   || 0,
      fall:    zone.points_fall    || 0,
      particle: zone.points_particle || 0,
    };
    const ptTotal = pts.surface + pts.float + pts.fall + pts.particle;
    calcMeasurements(zone, holidayMap).forEach(m => {
      const ds = format(m.date, 'yyyy-MM-dd');
      if (!ds.startsWith(prefix)) return;
      events.push({ zoneId: zone.id, num: m.num, pts, ptTotal, category: zone.category,
                    bounds: getDragBounds(m, holidayMap), ds, done: completions.has(`${zone.id}_${m.num}`) });
    });
  });

  // catLoad[cat][date][type]: per-category per-type daily points
  const catLoad = {};
  // combinedLoad[date]: 질소가스+압축공기 total per day (event portion)
  const combinedLoad = {};
  // tempCombined[date]: temp schedule points (no category, contributes to combined)
  const tempCombined = {};

  tempSchedules.forEach(t => {
    if (!t.date || !t.date.startsWith(prefix)) return;
    tempCombined[t.date] = (tempCombined[t.date] || 0) + sumPoints(t);
  });
  events.forEach(e => {
    if (!catLoad[e.category]) catLoad[e.category] = {};
    const cl = catLoad[e.category][e.ds] || (catLoad[e.category][e.ds] = { surface:0, float:0, fall:0, particle:0 });
    TYPES.forEach(t => { cl[t] += e.pts[t]; });
    if (COMBINED_CATS.includes(e.category)) {
      combinedLoad[e.ds] = (combinedLoad[e.ds] || 0) + e.ptTotal;
    }
  });

  const effCombined = ds => (combinedLoad[ds] || 0) + (tempCombined[ds] || 0);

  const windowDays = bounds => {
    const days = [];
    let d = new Date(bounds.min);
    while (d <= bounds.max) {
      const ds = format(d, 'yyyy-MM-dd');
      if (ds.startsWith(prefix) && isWorkingDay(d, holidayMap)) days.push(ds);
      d = addDays(d, 1);
    }
    return days;
  };

  const movable = events.filter(e => !e.done && e.ptTotal > 0);
  movable.forEach(e => { e.win = windowDays(e.bounds); });

  const overrides = {};
  const maxIter = movable.length * 10 + 50;

  // 1) 그룹 우선 배정 — 같은 그룹(폴더)의 측정은 측정주기 창이 겹치면 먼저
  // 같은 날로 모은다. 그 다음(2)에서 이 배치를 기준으로 측정주기(유형별) 용량을
  // 맞추고, 그래도 빈 날이 남으면(3)에서 채운다.
  // Capacity constraints are respected; if a day can't fit all group members, skip that cluster.
  if (namedGroups.length > 0) {
    const zoneToGroup = new Map();
    namedGroups.forEach(g => { (g.zoneIds || []).forEach(zid => zoneToGroup.set(zid, g.id)); });

    const groupEvtMap = new Map();
    events.forEach(e => {
      const gid = zoneToGroup.get(e.zoneId);
      if (gid == null) return;
      if (!groupEvtMap.has(gid)) groupEvtMap.set(gid, []);
      groupEvtMap.get(gid).push(e);
    });

    groupEvtMap.forEach(gevts => {
      if (gevts.length < 2) return;

      // Cluster events whose measurement-period windows overlap
      const visited = new Set();
      for (let i = 0; i < gevts.length; i++) {
        if (visited.has(i)) continue;
        const cluster = [i];
        visited.add(i);
        for (let j = i + 1; j < gevts.length; j++) {
          if (visited.has(j)) continue;
          const overlaps = cluster.some(ci => {
            const a = gevts[ci], b = gevts[j];
            return a.bounds.max >= b.bounds.min && a.bounds.min <= b.bounds.max;
          });
          if (overlaps) { cluster.push(j); visited.add(j); }
        }

        const clusterEvts = cluster.map(ci => gevts[ci]);
        if (clusterEvts.length < 2) continue;

        const movableCluster = clusterEvts.filter(e => !e.done && e.ptTotal > 0 && e.win && e.win.length > 0);
        if (movableCluster.length < 1) continue;

        // Intersection of all movable events' allowed day windows
        const commonDays = movableCluster.reduce(
          (days, e) => days.filter(d => e.win.includes(d)),
          movableCluster[0].win.slice()
        );
        if (commonDays.length === 0) continue;

        // Prefer days where already-completed events in this cluster are scheduled
        const doneDays = new Set(clusterEvts.filter(e => e.done || e.ptTotal === 0).map(e => e.ds));
        const tryDays = commonDays.filter(d => doneDays.has(d)).length > 0
          ? commonDays.filter(d => doneDays.has(d))
          : commonDays;

        // 같은 그룹·같은 주기의 측정은 항상 같은 날로 모은다.
        // 용량을 지키는 날을 우선하되, 그런 날이 없으면 부하가 가장 낮은
        // 공통 가능일로 전원 함께 이동한다(그룹 단합 우선 — 한 건이라도
        // 옮겨야 하면 전부 같이 옮긴다).
        let bestDay = null, bestLoad = Infinity;        // 용량 만족
        let fallbackDay = null, fallbackLoad = Infinity; // 용량 초과 허용
        for (const day of tryDays) {
          // Delta on target day if all movable events move there
          const catDelta = {};
          let combDelta = 0;
          for (const e of movableCluster) {
            if (e.ds === day) continue;
            if (!catDelta[e.category]) catDelta[e.category] = { surface:0, float:0, fall:0, particle:0 };
            TYPES.forEach(t => { catDelta[e.category][t] += e.pts[t]; });
            if (COMBINED_CATS.includes(e.category)) combDelta += e.ptTotal;
          }

          let valid = true;
          for (const cat in catDelta) {
            const dl = catLoad[cat]?.[day] || {};
            for (const t of TYPES) {
              if (capacities[t] > 0 && (dl[t] || 0) + catDelta[cat][t] > capacities[t]) { valid = false; break; }
            }
            if (!valid) break;
          }
          if (valid && combDelta > 0 && capacities.combined > 0 && effCombined(day) + combDelta > capacities.combined) valid = false;

          const load = Object.values(catLoad).reduce((s, cm) => {
            const dl = cm[day];
            return s + (dl ? TYPES.reduce((ss, t) => ss + dl[t], 0) : 0);
          }, 0);
          if (load < fallbackLoad) { fallbackLoad = load; fallbackDay = day; }
          if (valid && load < bestLoad) { bestLoad = load; bestDay = day; }
        }

        const targetDay = bestDay || fallbackDay;
        if (!targetDay) continue;

        for (const e of movableCluster) {
          if (e.ds === targetDay) continue;
          const fc = catLoad[e.category]?.[e.ds];
          if (fc) TYPES.forEach(t => { fc[t] -= e.pts[t]; });
          if (!catLoad[e.category]) catLoad[e.category] = {};
          if (!catLoad[e.category][targetDay]) catLoad[e.category][targetDay] = { surface:0, float:0, fall:0, particle:0 };
          TYPES.forEach(t => { catLoad[e.category][targetDay][t] += e.pts[t]; });
          if (COMBINED_CATS.includes(e.category)) {
            combinedLoad[e.ds] = (combinedLoad[e.ds] || 0) - e.ptTotal;
            combinedLoad[targetDay] = (combinedLoad[targetDay] || 0) + e.ptTotal;
          }
          e.ds = targetDay;
          overrides[e.zoneId] = { ...(overrides[e.zoneId] || {}), [e.num]: targetDay };
        }
      }
    });
  }

  // 2) 측정주기(유형별) 용량 배정 — 1)의 그룹 배치를 그대로 둔 채, 하루 포인트가
  // 설정값을 넘는 날의 측정을 측정주기 창 안에서 여유 있는 날로 옮겨 맞춘다.
  for (let iter = 0; iter < maxIter; iter++) {
    // Find worst violation: (kind='type', cat, ds, type) or (kind='combined', ds)
    let worst = null, worstExcess = 0;

    for (const cat in catLoad) {
      for (const ds in catLoad[cat]) {
        const cl = catLoad[cat][ds];
        for (const t of TYPES) {
          const cap = capacities[t];
          if (cap > 0 && cl[t] > cap) {
            const ex = cl[t] - cap;
            if (ex > worstExcess) { worstExcess = ex; worst = { kind: 'type', cat, ds, type: t }; }
          }
        }
      }
    }
    for (const ds in combinedLoad) {
      const eff = effCombined(ds);
      const cap = capacities.combined;
      if (cap > 0 && eff > cap) {
        const ex = eff - cap;
        if (ex > worstExcess) { worstExcess = ex; worst = { kind: 'combined', ds }; }
      }
    }
    if (!worst) break;

    let best = null;
    if (worst.kind === 'type') {
      for (const e of movable) {
        if (e.category !== worst.cat || e.ds !== worst.ds || e.win.length < 2 || e.pts[worst.type] <= 0) continue;
        for (const target of e.win) {
          if (target === e.ds) continue;
          const targetCl = catLoad[e.category]?.[target] || { surface:0, float:0, fall:0, particle:0 };
          const newVal = targetCl[worst.type] + e.pts[worst.type];
          if (newVal < catLoad[worst.cat][worst.ds][worst.type] && (!best || newVal < best.metric)) {
            best = { e, target, metric: newVal };
          }
        }
      }
    } else {
      for (const e of movable) {
        if (!COMBINED_CATS.includes(e.category) || e.ds !== worst.ds || e.win.length < 2) continue;
        for (const target of e.win) {
          if (target === e.ds) continue;
          const newCombined = effCombined(target) + e.ptTotal;
          if (newCombined < effCombined(worst.ds) && (!best || newCombined < best.metric)) {
            best = { e, target, metric: newCombined };
          }
        }
      }
    }
    if (!best) break;

    const { e, target } = best;
    const fromCl = catLoad[e.category][e.ds];
    TYPES.forEach(t => { fromCl[t] -= e.pts[t]; });
    if (!catLoad[e.category][target]) catLoad[e.category][target] = { surface:0, float:0, fall:0, particle:0 };
    TYPES.forEach(t => { catLoad[e.category][target][t] += e.pts[t]; });
    if (COMBINED_CATS.includes(e.category)) {
      combinedLoad[e.ds] = (combinedLoad[e.ds] || 0) - e.ptTotal;
      combinedLoad[target] = (combinedLoad[target] || 0) + e.ptTotal;
    }
    e.ds = target;
    overrides[e.zoneId] = { ...(overrides[e.zoneId] || {}), [e.num]: target };
  }

  // 3) 빈 날짜 채우기 — 주말·공휴일·일정비우기를 제외한 이 달의 근무일 중 측정(또는
  // 임시일정)이 하나도 없는 날이 남지 않도록, 여러 건이 몰린 날에서 이동 가능한
  // 측정을 하나씩 당겨온다. 각 측정 고유의 이동 가능 창(win) 안에서만 옮긴다.
  // 그룹(1단계)에서 모아둔 배치는 항상 그룹·측정주기 배정이 우선이므로, 그룹에
  // 속한 구역의 측정은 빈 날 채우기의 이동 후보에서 제외해 흩어지지 않게 한다.
  {
    const groupedZoneIds = new Set();
    namedGroups.forEach(g => { (g.zoneIds || []).forEach(zid => groupedZoneIds.add(String(zid))); });

    const monthDays = [];
    const first = new Date(year, month - 1, 1);
    const last = new Date(year, month, 0);
    for (let d = new Date(first); d <= last; d = addDays(d, 1)) {
      if (isWorkingDay(d, holidayMap)) monthDays.push(format(d, 'yyyy-MM-dd'));
    }

    const dayCount = {};
    events.forEach(e => { if (e.ds.startsWith(prefix)) dayCount[e.ds] = (dayCount[e.ds] || 0) + 1; });
    tempSchedules.forEach(t => { if (t.date && t.date.startsWith(prefix)) dayCount[t.date] = (dayCount[t.date] || 0) + 1; });

    const emptyDays = monthDays.filter(ds => !dayCount[ds]);
    emptyDays.forEach(emptyDs => {
      // 후보: 원래 날짜에 2건 이상 있어 하나를 옮겨도 그 날이 비지 않고, 이 빈 날짜가
      // 이동 가능 창(win) 안에 있는 이동 가능 측정. 그룹 소속 구역은 제외. 가장
      // 몰려있는 날에서 우선 당겨온다.
      const candidates = movable
        .filter(e => (dayCount[e.ds] || 0) > 1 && e.win.includes(emptyDs) && !groupedZoneIds.has(String(e.zoneId)))
        .sort((a, b) => (dayCount[b.ds] || 0) - (dayCount[a.ds] || 0));
      const e = candidates[0];
      if (!e) return; // 채울 수 있는 이동 가능 측정이 없음 (그대로 빈 날로 남음)

      const from = e.ds;
      dayCount[from] -= 1;
      dayCount[emptyDs] = (dayCount[emptyDs] || 0) + 1;

      const fromCl = catLoad[e.category]?.[from];
      if (fromCl) TYPES.forEach(t => { fromCl[t] -= e.pts[t]; });
      if (!catLoad[e.category]) catLoad[e.category] = {};
      if (!catLoad[e.category][emptyDs]) catLoad[e.category][emptyDs] = { surface: 0, float: 0, fall: 0, particle: 0 };
      TYPES.forEach(t => { catLoad[e.category][emptyDs][t] += e.pts[t]; });
      if (COMBINED_CATS.includes(e.category)) {
        combinedLoad[from] = (combinedLoad[from] || 0) - e.ptTotal;
        combinedLoad[emptyDs] = (combinedLoad[emptyDs] || 0) + e.ptTotal;
      }
      e.ds = emptyDs;
      overrides[e.zoneId] = { ...(overrides[e.zoneId] || {}), [e.num]: emptyDs };
    });
  }

  return overrides;
}

// Build a date→name map for a given year range, expanding recurring holiday defs.
export function buildHolidayMap(holidayDefs, fromYear, toYear) {
  const map = {};
  const pad = n => String(n).padStart(2, '0');
  // 모든 발생일 수집 (대체공휴일 처리를 위해 기본 공휴일을 먼저 모두 등록한 뒤 처리)
  const occurrences = []; // { date, name, substitute, before, after }
  holidayDefs.forEach(h => {
    const sub = !!h.substitute;
    const before = Math.max(0, parseInt(h.bridgeBefore) || 0);
    const after = Math.max(0, parseInt(h.bridgeAfter) || 0);
    const push = dateStr => occurrences.push({ date: dateStr, name: h.name, substitute: sub, before, after });
    if (h.lunar) {
      // 음력 공휴일: 저장된 date는 'L'+음력ISO. 양력으로 변환해 등록.
      const [ly, lmm, ldd] = h.date.replace(/^L/, '').split('-').map(Number);
      const conv = (yr) => {
        const sol = lunarToSolar(yr, lmm, ldd, !!h.leapMonth);
        if (sol) push(format(sol, 'yyyy-MM-dd'));
      };
      if (!h.repeat || h.repeat.type === 'none') {
        conv(ly); // 1회성: 입력한 음력 연도 그대로
      } else {
        // 매년 반복(음력은 yearly만 의미 있음)
        for (let yr = fromYear; yr <= toYear; yr++) conv(yr);
      }
      return;
    }
    if (!h.repeat || h.repeat.type === 'none') {
      push(h.date);
    } else if (h.repeat.type === 'yearly') {
      const [, mm, dd] = h.date.split('-');
      for (let yr = fromYear; yr <= toYear; yr++) push(`${yr}-${mm}-${dd}`);
    } else {
      for (let yr = fromYear; yr <= toYear; yr++) {
        for (let mo = 1; mo <= 12; mo++) {
          const daysInMo = new Date(yr, mo, 0).getDate();
          if (h.repeat.type === 'monthly') {
            const d = Number(h.date.split('-')[2]);
            if (d <= daysInMo) push(`${yr}-${pad(mo)}-${pad(d)}`);
          } else if (h.repeat.type === 'nth-weekday') {
            const { nth, dow } = h.repeat;
            let count = 0;
            for (let d = 1; d <= daysInMo; d++) {
              if (new Date(yr, mo - 1, d).getDay() === dow) {
                count++;
                if (count === nth) { push(`${yr}-${pad(mo)}-${pad(d)}`); break; }
              }
            }
          }
        }
      }
    }
  });

  // 1차: 기본 공휴일 등록
  occurrences.forEach(o => { map[o.date] = o.name; });

  // 2차: 연휴 — 기준일 앞/뒤 지정 일수를 "이름 연휴"로 등록 (이미 등록된 공휴일은 유지)
  occurrences.forEach(o => {
    if (!o.before && !o.after) return;
    const base = new Date(o.date + 'T00:00:00');
    for (let i = 1; i <= o.before; i++) { const ds = format(addDays(base, -i), 'yyyy-MM-dd'); if (!map[ds]) map[ds] = `${o.name} 연휴`; }
    for (let i = 1; i <= o.after; i++) { const ds = format(addDays(base, i), 'yyyy-MM-dd'); if (!map[ds]) map[ds] = `${o.name} 연휴`; }
  });

  // 3차: 대체공휴일 — 연휴 블록(기준일+앞뒤) 중 주말인 날 수만큼 블록 이후 평일에 대체 지정
  occurrences.forEach(o => {
    if (!o.substitute) return;
    const base = new Date(o.date + 'T00:00:00');
    const block = [];
    for (let i = o.before; i >= 1; i--) block.push(addDays(base, -i));
    block.push(base);
    for (let i = 1; i <= o.after; i++) block.push(addDays(base, i));
    const weekendCount = block.filter(d => d.getDay() === 0 || d.getDay() === 6).length;
    if (weekendCount === 0) return;
    let d = block[block.length - 1], added = 0;
    for (let guard = 0; guard < 30 && added < weekendCount; guard++) {
      d = addDays(d, 1);
      const wd = d.getDay(), ds = format(d, 'yyyy-MM-dd');
      if (wd !== 0 && wd !== 6 && !map[ds]) { map[ds] = `${o.name} 대체공휴일`; added++; }
    }
  });

  return map;
}

// Auto-create cascade schedule zones for P1→P2→P3→유지관리.
// Gaps: P1 end +3 weeks → P2; P2/P3 end +1 month → next grade. Skips weekends & holidays.
// Returns array of { zoneData } to upsert; caller handles persistence.
export function computeCascadeSchedules(startZone, allZones, holidayMap = {}) {
  const PROGRESSION = ['P1', 'P2', 'P3', '유지관리'];
  const startIdx = PROGRESSION.indexOf(startZone.grade);
  if (startIdx < 0 || startIdx >= PROGRESSION.length - 1) return [];

  const results = [];
  let currentZone = startZone;

  for (let i = startIdx + 1; i < PROGRESSION.length; i++) {
    const nextGrade = PROGRESSION[i];
    // 공휴일 맵을 함께 넘겨 달력과 같은 날짜로 계산한다 — 넘기지 않으면 수동으로
    // 옮겨둔 회차의 허용 범위 판정이 달라져 그 이동이 무시된 채 계산됐다.
    const ms = calcMeasurements(currentZone, holidayMap);
    if (!ms.length) break;

    // 다음 단계는 앞 단계의 "실제 마지막 측정일" 다음에 시작해야 한다. 계산상
    // 기준일(baseDate)을 쓰면 마지막 회차를 뒤로 옮겨도 다음 단계가 그만큼 밀리지
    // 않아 간트차트에서 앞뒤 단계가 겹쳤다.
    const endDate = ms[ms.length - 1].date;
    let nextDate = nextGrade === 'P2' ? addDays(endDate, 21) : addMonths(endDate, 1);

    let iter = 0;
    while (iter < 14 && (nextDate.getDay() === 0 || nextDate.getDay() === 6 || !!holidayMap[format(nextDate, 'yyyy-MM-dd')])) {
      nextDate = addDays(nextDate, 1);
      iter++;
    }

    const nextStartStr = format(nextDate, 'yyyy-MM-dd');
    const knownZones = [...allZones, ...results.map(r => r.zoneData)];
    const existing = knownZones.find(z =>
      z.name === startZone.name && z.category === startZone.category && z.grade === nextGrade
    );

    const zoneData = existing
      ? { ...existing, schedule_start: nextStartStr, schedule_overrides: {} }
      : { name: startZone.name, category: startZone.category, grade: nextGrade, clean_grade: startZone.clean_grade ?? null,
          points_float: startZone.points_float || 0, points_fall: startZone.points_fall || 0,
          points_surface: startZone.points_surface || 0, points_particle: startZone.points_particle || 0,
          schedule_start: nextStartStr, schedule_overrides: {}, monthly_weekday_rule: null, monthly_day_rule: null };

    results.push({ zoneData });
    currentZone = zoneData;
  }

  return results;
}
