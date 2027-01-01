import { ApplicationConfig, inject, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideRouter, withComponentInputBinding } from '@angular/router';
import { routes } from './app.routes';
import { Workbench } from './core/workbench';
import { currentWorkspace } from './core/workspace';
import { DemoWorkbench } from './demo/demo-workbench';
import { LiveWorkbench } from './live/live-workbench';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideRouter(routes, withComponentInputBinding()),
    DemoWorkbench,
    LiveWorkbench,
    {
      provide: Workbench,
      useFactory: () =>
        currentWorkspace() === 'demo' ? inject(DemoWorkbench) : inject(LiveWorkbench),
    },
  ],
};
