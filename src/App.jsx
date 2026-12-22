import { useState, useEffect, useRef } from 'react';
import Dashboard from './components/Dashboard';
import Sop from './components/Sop';
import Calibration from './components/Calibration';
import UsagePoints from './components/UsagePoints';
import TestBoard from './components/TestBoard';
import WaterPlan from './components/WaterPlan';
import AnnualPlan from './components/AnnualPlan';
import ZoneStatus from './components/ZoneStatus';
import ZoneGantt from './components/ZoneGantt';
import TodoToday from './components/TodoToday';
import CalendarView from './components/CalendarView';
import UpdateNotifier from './components/UpdateNotifier';
import ErrorBoundary from './components/ErrorBoundary';
import SyncChangeNotifier from './components/SyncChangeNotifier';
import SyncControl from './components/SyncControl';
import FirstRunSetup from './components/FirstRunSetup';
import BackupControl from './components/BackupControl';
import Login from './components/Login';
import MemberManager from './components/MemberManager';
import ChangePasswordModal from './components/ChangePasswordModal';
import { syncGetConfig, seedInitialData, fetchScheduleConfig, getAutoStart, setAutoStart, getUpdateChannel, setUpdateChannel, adminIsUnlocked, setCurrentMemberOnMain, fetchGuestAccess, memberChangePassword, fetchMembers, syncAfterChange, syncWarningText } from './lib/api';
import { setScheduleConfig } from './lib/schedule';
import { INITIAL_CALIBRATION, MONITORING_ZONES } from './data/initialData';

const MENU = [
  { id: 'dashboard', label: '대시보드', icon: '📊' },
  { id: 'todo', label: '오늘의 할일', icon: '✅' },
  // 개인별 업무표(예전 TEST 메뉴, id는 권한 호환을 위해 'test' 그대로) — 관리자는 허용 목록에 체크하지 않아도 항상 보이고, 다른 계정은 권한 설정에서 허용해야 보인다.
  // 예전 '주간근무' 메뉴는 없앴다(직원 관리와 업무 배치는 이 화면에서 한다).
  { id: 'test', label: '개인별 업무표', icon: '👥', adminAlways: true },
  { id: 'usagepoints', label: '업무별 진행상황', icon: '📍' },
  { id: 'calendar', label: '월별 모니터링 일정', icon: '📆' },
  // 용수모니터링 일정(WFI·UF·PW·PS 채취 계획) — 관리자는 항상 보이고, 다른 계정은 권한 설정에서 허용해야 보인다.
  { id: 'water', label: '용수모니터링 일정', icon: '💧', adminAlways: true },
  { id: 'status', label: '구역별 현황', icon: '📈' },
  { id: 'gantt',  label: '간트 차트',  icon: '📊' },
  { id: 'annual', label: '연간 계획 (AHU)', icon: '🔧' },
  { id: 'calibration', label: '교정 관리', icon: '⚙️' },
  // requiresLogin: 게스트 메뉴 제한을 꺼둔(전체 공개) PC에서도 로그인하지 않으면
  // 절대 보이지 않는다 — 권한 설정의 "로그인하지 않았을 때" 허용 목록과 무관하게
  // 아래 visibleMenu에서 항상 걸러진다.
  { id: 'sop', label: 'SOP', icon: '📘', requiresLogin: true },
];

export default function App() {
  const [page, setPage] = useState('dashboard');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // 사이드바 접기(아이콘만 보기) — 이 PC에 기억한다
  const [navCollapsed, setNavCollapsed] = useState(() => { try { return localStorage.getItem('em-nav-collapsed') === '1'; } catch { return false; } });
  function toggleNav(v) { setNavCollapsed(prev => { const n = typeof v === 'boolean' ? v : !prev; try { localStorage.setItem('em-nav-collapsed', n ? '1' : '0'); } catch { /* 저장 못 해도 이번 화면에는 적용 */ } return n; }); }
  const [year, setYear] = useState(new Date().getFullYear());
  const [ready, setReady] = useState(false);
  const [autoStart, setAutoStartState] = useState(false);
  const [updChannel, setUpdChannel] = useState(null); // { channel: 'stable'|'test', version } — 이 PC의 업데이트 채널
  const [adminUnlocked, setAdminUnlocked] = useState(false);
  const [showMemberChangePassword, setShowMemberChangePassword] = useState(false);
  const [scheduleJumpTarget, setScheduleJumpTarget] = useState(null); // {date, zoneId, num} — 구역별 현황 등에서 특정 일정으로 이동
  const [calibJumpTarget, setCalibJumpTarget] = useState(null); // 교정 항목 id — 달력의 "이번 달 교정 예정" 팝업 등에서 교정관리의 해당 기기로 이동

  // 월별 모니터링 일정(CalendarView)은 "일정 저장하기"를 눌러야 실제로 저장되는
  // 초안 상태를 갖는다. 저장하지 않은 초안이 있는 채로 다른 메뉴로 이동하면
  // 그 초안이 그대로 사라지므로, 이동 전에 저장할지 물어본다.
  const calendarRef = useRef(null);
  const [pendingNav, setPendingNav] = useState(null); // 확인 대기 중인 이동 대상 메뉴 id
  const [usageAddFor, setUsageAddFor] = useState(null); // 개인별 업무표의 '담당 업무 + 업무추가' → 업무별 진행상황 추가 창을 이 담당자로 열기
  const [leaveSaving, setLeaveSaving] = useState(false);

  function requestPageChange(id) {
    setUsageAddFor(null);
    if (page === 'calendar' && id !== 'calendar' && calendarRef.current?.hasUnsavedChanges?.()) {
      setPendingNav(id);
      return;
    }
    setPage(id);
  }

  async function confirmLeaveSave() {
    setLeaveSaving(true);
    try { await calendarRef.current?.saveChanges?.(); } finally { setLeaveSaving(false); }
    setPage(pendingNav);
    setPendingNav(null);
  }
  function confirmLeaveDiscard() {
    calendarRef.current?.discardChanges?.();
    setPage(pendingNav);
    setPendingNav(null);
  }
  function cancelLeave() {
    setPendingNav(null);
  }

  // 로그인(선택 사항) — 로그인하지 않으면 "권한 설정"에서 정한 게스트 메뉴(또는
  // 전체 메뉴)가 보인다. 로그인하면 그 계정에 허용한 탭만 보이도록 사이드바 메뉴가
  // 좁혀지고, 계정에 관리자 권한(isAdmin)이 있으면 로그인 자체로 편집 권한도 함께
  // 열린다 — 예전의 별도 "관리자 잠금 해제"는 로그인 하나로 합쳐졌다.
  // "이 PC에서 자동 로그인"을 체크했을 때만 localStorage에 남겨 다음 실행 때도 유지한다.
  const [currentMember, setCurrentMember] = useState(() => {
    try { return JSON.parse(localStorage.getItem('em-current-member')) || null; } catch { return null; }
  });
  const [showLogin, setShowLogin] = useState(false);
  // 처음 설치한 PC(공유 설정 없음)에서 토큰을 입력해 공유 계정을 불러오는 설정 창
  const [showFirstRun, setShowFirstRun] = useState(false);
  const [setupNotice, setSetupNotice] = useState('');
  useEffect(() => {
    if (!window.electronAPI) return;
    let skipped = false;
    try { skipped = localStorage.getItem('em-first-run-skipped') === '1'; } catch { /* ignore */ }
    if (skipped) return;
    syncGetConfig().then(c => { if (c && !c.gistId) setShowFirstRun(true); }).catch(() => {});
  }, []);
  const [showMemberManager, setShowMemberManager] = useState(false);

  // 로그인하지 않았을 때 보이는 메뉴 제한(관리자가 "권한 설정"에서 지정) — null이면
  // 제한 없음(지금까지처럼 전체 메뉴).
  const [guestAllowedTabs, setGuestAllowedTabs] = useState(null);
  function reloadGuestAccess() {
    fetchGuestAccess().then(c => setGuestAllowedTabs(c?.allowedTabs || null)).catch(() => {});
  }
  useEffect(() => { reloadGuestAccess(); }, []);

  const visibleMenu = (currentMember
    ? MENU.filter(m => (currentMember.allowedTabs || []).includes(m.id) || (m.adminAlways && currentMember.isAdmin))
    : (guestAllowedTabs ? MENU.filter(m => guestAllowedTabs.includes(m.id)) : MENU)
  ).filter(m => !m.requiresLogin || currentMember); // SOP처럼 로그인 필수인 메뉴는 게스트 설정과 무관하게 숨김

  function handleLoggedIn(member, remember) {
    setCurrentMember(member);
    try {
      if (remember) localStorage.setItem('em-current-member', JSON.stringify(member));
      else localStorage.removeItem('em-current-member');
    } catch { /* ignore */ }
    setShowLogin(false);
    if (!(member.allowedTabs || []).includes(page)) setPage((member.allowedTabs || [])[0] || 'dashboard');
  }
  function handleLogout() {
    setCurrentMember(null);
    try { localStorage.removeItem('em-current-member'); } catch { /* ignore */ }
  }

  // 권한 설정에서 지금 로그인한 계정 자신의 allowedTabs/isAdmin을 바꿔도, 로그인할
  // 때 저장해둔 currentMember는 자동으로 갱신되지 않아 메뉴가 그대로였다 —
  // "권한 설정" 창을 닫을 때마다 서버 최신 값으로 다시 맞춰준다.
  // auto: 다른 PC에서 바뀐 권한이 동기화로 내려온 것을 자동으로 따라갈 때 — 이 PC의 계정 목록에 아직 없어도(동기화 전)
  // 로그아웃시키지 않고, 값이 실제로 달라졌을 때만 갱신한다.
  function refreshCurrentMember(auto = false) {
    if (!currentMember) return;
    fetchMembers().then(list => {
      const fresh = (list || []).find(m => m.id === currentMember.id);
      if (!fresh) { if (!auto) handleLogout(); return; } // 계정이 삭제된 경우
      const updated = { id: fresh.id, username: fresh.username, allowedTabs: fresh.allowedTabs || [], isAdmin: !!fresh.isAdmin };
      if (auto && JSON.stringify(updated) === JSON.stringify({ id: currentMember.id, username: currentMember.username, allowedTabs: currentMember.allowedTabs || [], isAdmin: !!currentMember.isAdmin })) return;
      setCurrentMember(updated);
      try {
        if (localStorage.getItem('em-current-member')) localStorage.setItem('em-current-member', JSON.stringify(updated));
      } catch { /* ignore */ }
    }).catch(() => {});
  }
  // 관리자가 다른 PC에서 권한(TEST 메뉴 등)을 바꾸면 동기화로 이 PC의 계정 정보는 바뀌는데, 로그인할 때 저장해 둔
  // 내 권한은 그대로라 메뉴가 안 보였다 — 데이터가 바뀔 때마다, 그리고 주기적으로 최신 권한으로 맞춘다.
  useEffect(() => {
    if (!currentMember) return;
    const refresh = () => refreshCurrentMember(true);
    refresh();
    const off = window.electronAPI?.onDataChanged?.(refresh);
    const t = setInterval(refresh, 30000);
    return () => { off?.(); clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentMember?.id, JSON.stringify(currentMember?.allowedTabs || []), !!currentMember?.isAdmin]);

  // 지금 보이는 메뉴(로그인 계정 권한 또는 비로그인 시 게스트 제한)에 현재 페이지가
  // 없으면 허용된 첫 메뉴로 보정한다 — 앱 시작 시 재수화, 로그인·로그아웃, 관리자가
  // 게스트 제한을 방금 켠 경우 등 모두 여기서 한 번에 처리된다.
  useEffect(() => {
    // visibleMenu 자체가 이미 계정 권한·게스트 제한·requiresLogin(SOP 등)을 모두
    // 반영한 목록이라, 로그아웃 등으로 그 목록에서 현재 페이지가 빠지면 첫 메뉴로
    // 보정한다 — 예: SOP를 보다가 로그아웃하면(게스트 제한이 전혀 없어도 SOP는
    // 로그인 전용이라) 화면이 빈 채로 남지 않고 첫 메뉴로 돌아간다.
    const allowedIds = visibleMenu.map(m => m.id);
    if (!allowedIds.includes(page)) setPage(allowedIds[0] || 'dashboard');
  }, [currentMember, guestAllowedTabs]);

  // 로그인 상태가 바뀔 때마다(로그인·로그아웃·앱 시작 시 재수화 포함) main
  // 프로세스에 알려준다 — 관리자가 이 계정에 발급해 둔 토큰이 있으면 이 PC의
  // 공유 업로드에 자동으로 쓰인다.
  useEffect(() => {
    setCurrentMemberOnMain(currentMember?.id).catch(() => {});
  }, [currentMember]);

  // 구역별 현황 등 다른 화면에서 특정 측정일을 클릭하면 월별 모니터링 일정으로
  // 이동해 그 날짜를 선택하고 깜빡여 보여준다. 로그인 계정에 그 메뉴가 허용되지
  // 않았다면(구역별 현황만 허용된 계정 등) 이동하지 않는다.
  function jumpToSchedule(date, zoneId, num) {
    if (currentMember && !(currentMember.allowedTabs || []).includes('calendar')) return;
    if (!currentMember && guestAllowedTabs && !guestAllowedTabs.includes('calendar')) return;
    setScheduleJumpTarget({ date, zoneId, num });
    setPage('calendar');
  }

  // 달력의 "이번 달 교정 예정" 팝업 등에서 교정 항목을 클릭하면 교정관리 화면으로
  // 이동해 해당 기기 행을 펼치고 강조해 보여준다.
  function jumpToCalibration(calibId) {
    if (currentMember && !(currentMember.allowedTabs || []).includes('calibration')) return;
    if (!currentMember && guestAllowedTabs && !guestAllowedTabs.includes('calibration')) return;
    setCalibJumpTarget(calibId);
    setPage('calibration');
  }

  useEffect(() => {
    if (window.electronAPI) getAutoStart().then(setAutoStartState).catch(() => {});
    if (window.electronAPI) getUpdateChannel().then(r => { if (r?.channel) setUpdChannel(r); }).catch(() => {});
  }, []);

  useEffect(() => {
    adminIsUnlocked().then(setAdminUnlocked).catch(() => {});
    if (window.electronAPI?.onAdminUnlockChanged) {
      return window.electronAPI.onAdminUnlockChanged(setAdminUnlocked);
    }
  }, []);

  async function toggleAutoStart(enabled) {
    setAutoStartState(enabled);
    try { await setAutoStart(enabled); } catch { /* ignore */ }
  }

  useEffect(() => {
    seedInitialData(INITIAL_CALIBRATION, MONITORING_ZONES)
      .then(() => fetchScheduleConfig())
      .then(cfg => { if (cfg) setScheduleConfig(cfg); })
      .then(() => setReady(true))
      .catch(() => setReady(true));
  }, []);

  if (!ready) {
    return (
      <div className="min-h-screen bg-gray-900 flex flex-col items-center justify-center gap-4">
        <div className="w-10 h-10 border-4 border-blue-500 border-t-transparent rounded-full animate-spin" />
        <p className="text-gray-400 text-sm">데이터 초기화 중...</p>
      </div>
    );
  }

  // 지금 페이지를 실제로 볼 수 있는지 — 로그인 전에는 게스트 허용 메뉴가 비어 있는
  // 것이 기본이라, 이때 화면 내용도 함께 막아야 한다. 막으면 해당 화면 컴포넌트가
  // 아예 그려지지 않아 자료도 불러오지 않는다(로그인해야 비로소 받아온다).
  const pageAllowed = visibleMenu.some(m => m.id === page);
  const currentMenu = visibleMenu.find(m => m.id === page);

  return (
    <div className="flex h-screen bg-gray-100 overflow-hidden">
      {sidebarOpen && (
        <div className="fixed inset-0 bg-black/40 z-20 lg:hidden" onClick={() => setSidebarOpen(false)} />
      )}

      <aside className={`fixed lg:static inset-y-0 left-0 z-30 w-64 ${navCollapsed ? 'lg:w-16' : ''} transition-[width] bg-gray-900 text-white flex flex-col transform transition-transform duration-200 ${sidebarOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'}`}>
        <div className={`relative py-5 border-b border-gray-700 ${navCollapsed ? 'px-5 lg:px-0 lg:text-center' : 'px-5'}`}>
          <div className="text-2xl mb-1">🧪</div>
          <div className={navCollapsed ? 'lg:hidden' : ''}>
            <h1 className="text-base font-bold text-white leading-tight">환경 모니터링</h1>
            <p className="text-xs text-gray-400 mt-0.5">EM Management System</p>
          </div>
          {/* 사이드바 접기/펼치기(넓은 화면에서만) */}
          <button type="button" onClick={() => toggleNav()} title={navCollapsed ? '사이드바 펼치기' : '사이드바 접기(아이콘만 보기)'}
            className={`hidden lg:flex items-center justify-center w-7 h-7 rounded-md text-gray-400 hover:text-white hover:bg-gray-800 ${navCollapsed ? 'mx-auto mt-1' : 'absolute top-4 right-3'}`}>
            {navCollapsed ? '»' : '«'}
          </button>
        </div>

        <nav className="flex-1 py-4 overflow-y-auto">
          {visibleMenu.map(item => (
            <button
              key={item.id}
              onClick={() => { requestPageChange(item.id); setSidebarOpen(false); }}
              title={navCollapsed ? item.label : undefined}
              className={`w-full text-left px-5 py-3 flex items-center gap-3 text-sm transition-colors ${navCollapsed ? 'lg:justify-center lg:px-0' : ''} ${
                page === item.id ? 'bg-blue-600 text-white' : 'text-gray-300 hover:bg-gray-800 hover:text-white'
              }`}
            >
              <span className="text-base">{item.icon}</span>
              <span className={navCollapsed ? 'lg:hidden' : ''}>{item.label}</span>
            </button>
          ))}
        </nav>

        <div className={navCollapsed ? 'lg:hidden' : ''}><UpdateNotifier /></div>
        {navCollapsed && <div className="hidden lg:block"><UpdateNotifier compact onExpand={() => toggleNav(false)} /></div>}
        <SyncChangeNotifier />

        {/* 접었을 때: 로그인 상태 아이콘만(누르면 펼침 / 로그인 전이면 로그인 창) */}
        {navCollapsed && (
          <div className="hidden lg:flex justify-center pb-3">
            <button type="button" onClick={() => (currentMember ? toggleNav(false) : setShowLogin(true))}
              title={currentMember ? `${currentMember.username} — 눌러서 사이드바 펼치기` : '로그인'}
              className="w-10 h-10 rounded-lg bg-gray-800 hover:bg-gray-700 text-base">{currentMember ? (currentMember.isAdmin ? '👑' : '👤') : '🔒'}</button>
          </div>
        )}
        <div className={navCollapsed ? 'lg:hidden' : ''}>
        {/* 로그인 — 관리자 계정으로 로그인하면 그 자체로 편집 권한(관리자 잠금)도 함께 열린다. */}
        <div className="px-4 pt-1.5 pb-3">
          {currentMember ? (
            <div className="flex items-center gap-2">
              <span className="flex-1 text-xs text-gray-300 truncate" title={`허용된 메뉴: ${currentMember.isAdmin ? '관리자(개인별 업무표 포함) · ' : ''}${(currentMember.allowedTabs || []).map(t => MENU.find(x => x.id === t)?.label || t).join(', ') || '없음'}`}>
                {currentMember.isAdmin ? '👑' : '👤'} {currentMember.username}
              </span>
              <button onClick={() => setShowMemberChangePassword(true)} title="비밀번호 변경"
                className="text-[11px] px-1.5 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-300">🔑</button>
              <button onClick={handleLogout} className="text-[11px] px-2 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-300">로그아웃</button>
            </div>
          ) : (
            <button onClick={() => setShowLogin(true)}
              className="w-full py-1.5 rounded bg-gray-800 hover:bg-gray-700 text-xs text-gray-300">
              🔒 로그인
            </button>
          )}
        </div>

        {adminUnlocked && (
          <div className="px-4 py-3 border-t border-gray-700 space-y-1.5">
            <button onClick={() => setShowMemberManager(true)}
              className="w-full py-1.5 rounded bg-gray-800 hover:bg-gray-700 text-xs text-gray-300">
              🔐 권한 설정
            </button>
          </div>
        )}

        {window.electronAPI && (
          <label className="mx-4 mb-2 flex items-center gap-2 text-xs text-gray-400 cursor-pointer select-none">
            <input type="checkbox" checked={autoStart} onChange={e => toggleAutoStart(e.target.checked)} />
            부팅 시 자동 시작 (백그라운드 알람)
          </label>
        )}
        {/* 테스트 채널 — 켠 PC만 작업 중인 버전(테스트 릴리즈)으로 업데이트된다. 다른 PC는 정식 배포만 받는다.
            스위치는 관리자에게만 보이고, 테스트 채널인 PC에는 누구에게나 표시가 남는다. */}
        {window.electronAPI && updChannel && (adminUnlocked || updChannel.channel === 'test') && (
          <label className={`mx-4 mb-2 flex items-center gap-2 text-xs cursor-pointer select-none ${updChannel.channel === 'test' ? 'text-amber-300' : 'text-gray-400'}`}
            title={updChannel.channel === 'test' ? '이 PC는 테스트 버전으로 업데이트됩니다. 끄면 다음 정식 배포부터 정식 버전을 받습니다.' : '켜면 이 PC만 작업 중인 테스트 버전으로 업데이트됩니다(다른 PC는 영향 없음).'}>
            <input type="checkbox" checked={updChannel.channel === 'test'} disabled={!adminUnlocked}
              onChange={async e => { const ch = e.target.checked ? 'test' : 'stable'; setUpdChannel(c => ({ ...c, channel: ch })); try { await setUpdateChannel(ch); } catch { /* 다음 실행 때 다시 읽는다 */ } }} />
            🧪 테스트 버전 받기 <span className="text-[10px] text-gray-500">v{updChannel.version}</span>
          </label>
        )}

        <SyncControl adminUnlocked={adminUnlocked} />
        <BackupControl adminUnlocked={adminUnlocked} />
        </div>
      </aside>

      {showLogin && <Login onClose={() => setShowLogin(false)} onLoggedIn={handleLoggedIn} />}
      {showFirstRun && (
        <FirstRunSetup
          onSkip={() => { try { localStorage.setItem('em-first-run-skipped', '1'); } catch { /* ignore */ } setShowFirstRun(false); }}
          onDone={(count) => {
            setShowFirstRun(false);
            setSetupNotice(`공유 계정 ${count}개를 불러왔습니다. 로그인하세요.`);
            setShowLogin(true);
            setTimeout(() => setSetupNotice(''), 8000);
          }}
        />
      )}
      {setupNotice && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[600] px-4 py-2.5 rounded-xl bg-emerald-600 text-white text-sm font-medium shadow-xl">✅ {setupNotice}</div>
      )}

      {showMemberManager && adminUnlocked && (
        <MemberManager menu={MENU} onClose={() => { setShowMemberManager(false); reloadGuestAccess(); refreshCurrentMember(); }} />
      )}

      {showMemberChangePassword && currentMember && (
        <ChangePasswordModal
          title={`${currentMember.username} 비밀번호 변경`}
          onSubmit={async (oldPassword, newPassword) => {
            const r = await memberChangePassword(currentMember.id, oldPassword, newPassword);
            if (!r?.ok) return r;
            // 바꾼 비밀번호는 다른 PC의 로그인에 바로 영향을 주므로 그 자리에서 공유에 올린다.
            const s = await syncAfterChange();
            return { ...r, shareWarning: s.shared ? '' : syncWarningText(s) };
          }}
          onClose={ok => { setShowMemberChangePassword(false); if (ok) alert('비밀번호가 변경되었습니다.'); }}
        />
      )}

      {pendingNav && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/40" onClick={cancelLeave}>
          <div className="bg-white rounded-2xl shadow-2xl w-[380px] max-w-[92vw]" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-gray-100 flex items-center gap-2">
              <span className="text-lg">⚠️</span>
              <h3 className="text-base font-bold text-gray-900">저장하지 않은 일정 변경사항</h3>
            </div>
            <div className="px-5 py-4">
              <p className="text-sm text-gray-600 leading-relaxed">
                "일정 저장하기"를 누르지 않은 변경사항이 있습니다. 저장하지 않고 다른 메뉴로 이동하면 변경사항이 사라집니다.
              </p>
            </div>
            <div className="px-5 py-3 border-t border-gray-100 flex flex-col gap-2">
              <button onClick={confirmLeaveSave} disabled={leaveSaving}
                className="w-full py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-60">
                {leaveSaving ? '저장 중…' : '💾 저장하고 이동'}
              </button>
              <button onClick={confirmLeaveDiscard} disabled={leaveSaving}
                className="w-full py-2 bg-red-50 text-red-600 rounded-lg text-sm font-medium hover:bg-red-100 disabled:opacity-60">
                저장하지 않고 이동
              </button>
              <button onClick={cancelLeave} disabled={leaveSaving}
                className="w-full py-2 border border-gray-300 text-gray-600 rounded-lg text-sm font-medium hover:bg-gray-50 disabled:opacity-60">
                취소
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <header className="bg-white border-b border-gray-200 px-4 py-3 flex items-center gap-3 lg:hidden">
          <button onClick={() => setSidebarOpen(true)} className="p-1.5 rounded-lg hover:bg-gray-100">
            <svg className="w-5 h-5 text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          </button>
          <span className="font-semibold text-gray-800">
            {currentMenu ? `${currentMenu.icon} ${currentMenu.label}` : '🧪 환경 모니터링'}
          </span>
        </header>

        <main className="flex-1 overflow-y-auto">
          {!pageAllowed ? (
            <div className="h-full flex flex-col items-center justify-center text-center px-6">
              <div className="text-4xl mb-3">🔒</div>
              <h2 className="text-lg font-bold text-gray-800 mb-1.5">
                {currentMember ? '볼 수 있는 메뉴가 없습니다' : '로그인이 필요합니다'}
              </h2>
              <p className="text-sm text-gray-500 mb-5 max-w-xs leading-relaxed">
                {currentMember
                  ? '이 계정에 허용된 메뉴가 없습니다. 관리자에게 메뉴 권한을 요청하세요.'
                  : '로그인하면 계정에 허용된 메뉴와 자료가 표시됩니다.'}
              </p>
              {!currentMember && (
                <button onClick={() => setShowLogin(true)}
                  className="px-5 py-2.5 bg-blue-600 text-white rounded-lg text-sm font-semibold hover:bg-blue-700">
                  로그인
                </button>
              )}
            </div>
          ) : (
            <ErrorBoundary resetKey={page}>
          {page === 'dashboard' && <Dashboard year={year} onJumpToCalibration={jumpToCalibration} />}
          {page === 'todo' && <TodoToday currentMember={currentMember} />}
          {page === 'calendar' && (
            <CalendarView ref={calendarRef} year={year} onYearChange={setYear} adminUnlocked={adminUnlocked}
              currentMember={currentMember}
              jumpTarget={scheduleJumpTarget} onJumpTargetConsumed={() => setScheduleJumpTarget(null)}
              onJumpToCalibration={jumpToCalibration} />
          )}
          {page === 'status' && <ZoneStatus year={year} onYearChange={setYear} onJumpToSchedule={jumpToSchedule} />}
          {page === 'gantt'  && <ZoneGantt  year={year} onYearChange={setYear} />}
          {page === 'annual' && <AnnualPlan year={year} onYearChange={setYear} />}
          {page === 'calibration' && (
            <Calibration adminUnlocked={adminUnlocked}
              jumpTarget={calibJumpTarget} onJumpTargetConsumed={() => setCalibJumpTarget(null)} />
          )}
          {page === 'usagepoints' && <UsagePoints adminUnlocked={adminUnlocked} currentMember={currentMember} addFor={usageAddFor} />}
          {page === 'water' && <WaterPlan adminUnlocked={adminUnlocked} />}
          {page === 'test' && <TestBoard adminUnlocked={adminUnlocked} currentMember={currentMember} onOpenPage={requestPageChange} onAddUsageTask={(who) => { requestPageChange('usagepoints'); setUsageAddFor(who); }} />}
          {page === 'sop' && <Sop adminUnlocked={adminUnlocked} currentMember={currentMember} />}
            </ErrorBoundary>
          )}
        </main>
      </div>
    </div>
  );
}
