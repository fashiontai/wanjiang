import { Routes } from '@angular/router';
import { zh } from './core/zh';
import { Board } from './pages/board/board';
import { Overview } from './pages/overview/overview';

const title = zh.brand.title;

export const routes: Routes = [
  { path: '', component: Overview, title: title(zh.nav.overview) },
  { path: 'groups/:id', component: Board, title: title(zh.nav.board) },
  {
    path: 'tasks/:id',
    loadComponent: () => import('./pages/task/task').then((m) => m.TaskPage),
    title: title(zh.palette.task),
  },
  {
    path: 'agents',
    loadComponent: () => import('./pages/agents/agents').then((m) => m.AgentsPage),
    title: title(zh.nav.agents),
  },
  {
    path: 'agents/:id',
    loadComponent: () => import('./pages/agents/agents').then((m) => m.AgentsPage),
    title: title(zh.nav.agents),
  },
  {
    path: 'approvals',
    loadComponent: () => import('./pages/approvals/approvals').then((m) => m.ApprovalsPage),
    title: title(zh.nav.approvals),
  },
  {
    path: 'library',
    loadComponent: () => import('./pages/library/library').then((m) => m.LibraryPage),
    title: title(zh.nav.library),
  },
  {
    path: 'worktrees',
    loadComponent: () => import('./pages/worktrees/worktrees').then((m) => m.WorktreesPage),
    title: title(zh.nav.worktrees),
  },
  {
    path: 'settings',
    loadComponent: () => import('./pages/settings/settings').then((m) => m.SettingsPage),
    title: title(zh.nav.settings),
  },
  {
    path: '**',
    loadComponent: () => import('./pages/not-found/not-found').then((m) => m.NotFound),
    title: zh.brand.name,
  },
];
