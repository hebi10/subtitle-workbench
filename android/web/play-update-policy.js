export function canPresentPlayUpdate({ ready, visible, view, blocking, input }) {
  return ready && visible && (view === 'video' || view === 'jobs') && !blocking && !input;
}

const actionLabels = new Map([
  ['download', '업데이트'],
  ['store', 'Google Play에서 열기'],
  ['install', '재시작 후 설치'],
]);

export function playUpdateActionLabel(action) {
  return actionLabels.get(action) || '';
}
