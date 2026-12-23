const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // 데이터 CRUD
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),

  // 업데이트: 상태 이벤트 수신
  onUpdateStatus: (callback) => {
    // 자기 리스너만 뗀다(예전 removeAllListeners는 다른 화면의 업데이트 알림 수신까지 끊었다)
    const handler = (_event, status) => callback(status);
    ipcRenderer.on('update:status', handler);
    return () => ipcRenderer.removeListener('update:status', handler);
  },

  // 순서/그룹 관리 별도 창 (항상 위)
  openOrderManager: () => ipcRenderer.invoke('orderManager:open'),
  closeOrderManager: () => ipcRenderer.send('orderManager:close'),

  // 데이터 변경 알림 / 수신 (창 간 동기화)
  notifyDataChanged: () => ipcRenderer.send('app:dataChanged'),
  onDataChanged: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('app:dataChanged', handler);
    return () => ipcRenderer.removeListener('app:dataChanged', handler);
  },

  // 공유 동기화 상태 이벤트 수신
  onSyncStatus: (callback) => {
    const handler = (_event, status) => callback(status);
    ipcRenderer.on('sync:status', handler);
    return () => ipcRenderer.removeListener('sync:status', handler);
  },

  // 할일 알람 이벤트 수신 (인앱 팝업 표시용)
  onTodoAlarm: (callback) => {
    const handler = (_event, todo) => callback(todo);
    ipcRenderer.on('todo:alarm', handler);
    return () => ipcRenderer.removeListener('todo:alarm', handler);
  },

  // 관리자 잠금 상태 변경 수신 (창 간 동기화)
  onAdminUnlockChanged: (callback) => {
    const handler = (_event, unlocked) => callback(unlocked);
    ipcRenderer.on('admin:unlockChanged', handler);
    return () => ipcRenderer.removeListener('admin:unlockChanged', handler);
  },

  // 교정 첨부파일 일괄 이관 진행 상황 수신
  onCalibBackfillProgress: (callback) => {
    const handler = (_event, status) => callback(status);
    ipcRenderer.on('calibFile:backfillProgress', handler);
    return () => ipcRenderer.removeListener('calibFile:backfillProgress', handler);
  },
});
