import { useState, useEffect } from 'react';

const isElectron = typeof window !== 'undefined' && !!window.electronAPI;

// collapsed: 사이드바를 접었을 때(넓은 화면) — 작은 아이콘만 보여준다. '준비 완료' 아이콘은 누르면 바로 재시작하고,
// 나머지(다운로드 중·오류)는 사이드바를 펼친다(onExpand).
// 예전에는 접었을 때 이 컴포넌트를 하나 더 띄웠는데, 하나가 사라지며 업데이트 알림 수신을 통째로 끊어
// (preload의 removeAllListeners) 펼친 뒤 '지금 재시작' 카드가 안 보이는 문제가 있었다 — 이제 하나만 띄운다.
export default function UpdateNotifier({ collapsed = false, onExpand }) {
  const [status, setStatus] = useState(null);

  useEffect(() => {
    if (!isElectron) return;
    const unsubscribe = window.electronAPI.onUpdateStatus(setStatus);
    // 화면이 뜨기 전에 온 알림도 놓치지 않게 마지막 상태를 한 번 물어본다(예전 버전 본체에는 없어 실패해도 무시)
    window.electronAPI.invoke('update:getStatus').then(s => { if (s) setStatus(prev => prev || s); }).catch(() => {});
    return unsubscribe;
  }, []);

  if (!status || status.type === 'latest' || status.type === 'checking') return null;
  const install = () => window.electronAPI.invoke('update:install');
  const icon = status.type === 'downloading' ? '⬇️' : status.type === 'downloaded' ? '🔄' : status.type === 'error' ? '⚠️' : '🔔';
  const tip = status.type === 'downloading' ? `업데이트 다운로드 중 ${status.percent}%` : status.type === 'downloaded' ? `v${status.version} 준비 완료 — 누르면 지금 재시작합니다` : status.type === 'error' ? '업데이트 오류 — 눌러서 자세히 보기' : '업데이트 알림';
  const compactBtn = (
    <button type="button" onClick={status.type === 'downloaded' ? install : onExpand} title={tip}
      className={`mx-auto mb-2 w-10 h-10 rounded-lg text-base flex items-center justify-center ${getBg(status.type)}`}>{icon}</button>
  );

  return (
    <>
    {collapsed && <div className="hidden lg:block">{compactBtn}</div>}
    <div className={`mx-3 mb-3 rounded-lg text-xs overflow-hidden ${getBg(status.type)} ${collapsed ? 'lg:hidden' : ''}`}>
      {status.type === 'downloading' && (
        <div className="p-3">
          <div className="font-semibold text-white mb-2">
            ⬇️ 다운로드 중... {status.percent}%
          </div>
          <div className="w-full bg-white/20 rounded-full h-1.5 mb-1">
            <div
              className="bg-white h-1.5 rounded-full transition-all duration-300"
              style={{ width: `${status.percent}%` }}
            />
          </div>
          <div className="text-white/70">
            {status.transferred}MB / {status.total}MB
            &nbsp;({status.speed} KB/s)
          </div>
        </div>
      )}

      {status.type === 'downloaded' && (
        <div className="p-3">
          <div className="font-semibold text-white mb-1">
            ✅ v{status.version} 준비 완료
          </div>
          <div className="text-white/80 mb-2">재시작하면 업데이트됩니다.</div>
          <button
            onClick={install}
            className="w-full py-1.5 bg-white text-green-700 rounded font-semibold hover:bg-green-50 transition-colors"
          >
            지금 재시작
          </button>
        </div>
      )}

      {status.type === 'error' && (
        <div className="p-3">
          <div className="font-semibold text-red-200 mb-1">⚠️ 업데이트 오류</div>
          <div className="text-red-200/80 text-xs break-all">{status.message}</div>
          <button
            onClick={() => { setStatus(null); window.electronAPI.invoke('update:check'); }}
            className="mt-2 w-full py-1 bg-white/20 text-white rounded hover:bg-white/30"
          >
            다시 확인
          </button>
        </div>
      )}
    </div>
    </>
  );
}

function getBg(type) {
  if (type === 'downloading') return 'bg-blue-700';
  if (type === 'downloaded') return 'bg-green-600';
  if (type === 'error') return 'bg-red-700';
  return 'bg-gray-700';
}
