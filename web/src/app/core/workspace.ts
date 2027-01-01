export type WorkspaceMode = 'demo' | 'live';
const KEY = 'qunjiang.workspace';

/** 演示和真实是两个独立工作区，数据互不相通。默认打开真实工作区。 */
export const currentWorkspace = (): WorkspaceMode =>
  localStorage.getItem(KEY) === 'demo' ? 'demo' : 'live';

/** 切换后整页重新加载，避免两边的数据混在一起 */
export function switchWorkspace(mode: WorkspaceMode) {
  localStorage.setItem(KEY, mode);
  location.assign('/');
}
