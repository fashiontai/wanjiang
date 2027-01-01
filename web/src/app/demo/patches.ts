import { FileChange } from '../core/model';

const scroll: FileChange[] = [
  {
    path: 'src/notes/note-list.ts',
    kind: 'modified',
    patch: `@@ -12,9 +12,14 @@ export class NoteList {
   readonly notes = input.required<Note[]>();
-  open(note: Note) {
-    this.router.navigate(['notes', note.id]);
+  private readonly offsets = new Map<string, number>();
+
+  open(note: Note) {
+    this.offsets.set(this.folder(), this.viewport.scrollTop);
+    this.router.navigate(['notes', note.id]);
   }
+
+  restore() {
+    this.viewport.scrollTop = this.offsets.get(this.folder()) ?? 0;
+  }
 }`,
  },
  {
    path: 'src/notes/note-list.spec.ts',
    kind: 'added',
    patch: `@@ -0,0 +1,8 @@
+it('返回列表时回到原来的位置', async () => {
+  const list = await renderList(200);
+  list.scrollTo(1200);
+  await list.open(40);
+  await list.back();
+  expect(list.scrollTop()).toBe(1200);
+});`,
  },
];

const visible: FileChange[] = [
  {
    path: 'src/notes/visible-range.ts',
    kind: 'added',
    patch: `@@ -0,0 +1,11 @@
+// 只渲染看得见的笔记
+export function visibleRange(
+  scrollTop: number,
+  height: number,
+  row: number,
+) {
+  const first = Math.floor(scrollTop / row);
+  const count = Math.ceil(height / row) + 2;
+  return { first, last: first + count };
+}`,
  },
  {
    path: 'src/notes/note-list.html',
    kind: 'modified',
    patch: `@@ -3,5 +3,6 @@
 <div class="viewport" (scroll)="onScroll()">
-  @for (note of notes(); track note.id) {
+  <div [style.height.px]="offsetTop()"></div>
+  @for (note of visible(); track note.id) {
     <app-note-row [note]="note" />
   }
 </div>`,
  },
];

const timers: FileChange[] = [
  {
    path: 'src/sync/sync-loop.ts',
    kind: 'modified',
    patch: `@@ -8,11 +8,13 @@ export class SyncLoop {
-  start() {
-    setInterval(() => this.pull(), 5000);
+  private timer: ReturnType<typeof setInterval> | null = null;
+
+  start() {
+    this.timer ??= setInterval(() => this.pull(), 5000);
   }
   stop() {
-    this.active = false;
+    if (this.timer) clearInterval(this.timer);
+    this.timer = null;
   }
 }`,
  },
];

const colors: FileChange[] = [
  {
    path: 'src/tags/tag-color-picker.ts',
    kind: 'added',
    patch: `@@ -0,0 +1,13 @@
+const COLORS = ['coral', 'amber', 'moss', 'sky', 'plum'] as const;
+
+@Component({
+  selector: 'app-tag-color-picker',
+  template: \`
+    @for (c of colors; track c) {
+      <button [class]="c" (click)="picked.emit(c)" [attr.aria-label]="c"></button>
+    }
+  \`,
+})
+export class TagColorPicker {
+  readonly colors = COLORS;
+  readonly picked = output<(typeof COLORS)[number]>();
+}`,
  },
  {
    path: 'src/tags/tag-menu.html',
    kind: 'modified',
    patch: `@@ -5,3 +5,4 @@
   <button (click)="rename()">重命名</button>
+  <app-tag-color-picker (picked)="recolor($event)" />
   <button (click)="remove()">删除</button>`,
  },
];

const theme: FileChange[] = [
  {
    path: 'src/theme/legacy-theme.ts',
    kind: 'deleted',
    patch: `@@ -1,9 +0,0 @@
-/** @deprecated 请改用 ThemeStore */
-export function setTheme(name: string) {
-  document.body.dataset['theme'] = name;
-  localStorage.setItem('theme', name);
-}
-
-export function getTheme() {
-  return localStorage.getItem('theme') ?? 'light';
-}`,
  },
  {
    path: 'src/public-api.ts',
    kind: 'modified',
    patch: `@@ -4,5 +4,4 @@
 export * from './notes';
 export * from './tags';
-export * from './theme/legacy-theme';
 export * from './theme/theme-store';`,
  },
];

const login: FileChange[] = [
  {
    path: 'src/account/login-page.html',
    kind: 'modified',
    patch: `@@ -1,8 +1,11 @@
-<form class="legacy-login" (submit)="login()">
-  <input name="email" />
+<form class="login" (submit)="login()">
+  <h1>欢迎回来</h1>
+  <label>邮箱 <input name="email" type="email" autocomplete="email" /></label>
   <button>登录</button>
+  @if (failed()) {
+    <p role="alert">邮箱或密码不对，请再试一次</p>
+  }
 </form>`,
  },
];

const byTask: Record<string, FileChange[]> = {
  'N-121': colors,
  'N-122': theme,
  'N-124': login,
  'N-127': timers,
  'N-128': scroll,
  'N-129': visible,
};

/** 演示用的代码变更。没有专门准备的任务，给一份写明是演示的改动。 */
export function demoChanges(taskId: string, title: string): FileChange[] {
  return (
    byTask[taskId] ?? [
      {
        path: `src/demo/${taskId.toLowerCase()}.ts`,
        kind: 'added',
        patch: `@@ -0,0 +1,5 @@
+// 演示改动，不对应真实代码
+// 任务：${title}
+export function run() {
+  return 'ok';
+}`,
      },
      {
        path: `src/demo/${taskId.toLowerCase()}.spec.ts`,
        kind: 'added',
        patch: `@@ -0,0 +1,3 @@
+it('${title}', () => {
+  expect(run()).toBe('ok');
+});`,
      },
    ]
  );
}
