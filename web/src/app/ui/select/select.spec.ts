import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { Select } from './select';

@Component({
  imports: [Select],
  template: `<q-select
    label="引擎"
    [options]="options"
    [value]="value()"
    (valueChange)="changes.push($event)"
  />`,
})
class Host {
  options = [
    { value: 'a', label: '甲' },
    { value: 'b', label: '乙' },
  ];
  value = signal('a');
  changes: string[] = [];
}

describe('下拉框', () => {
  let host: Host;
  let root: HTMLElement;
  let settle: () => Promise<unknown>;
  const list = () => document.querySelector<HTMLElement>('[role=listbox]');
  const option = (i: number) => document.querySelectorAll<HTMLElement>('[role=option]')[i];
  const button = () => root.querySelector<HTMLButtonElement>('[role=combobox]')!;

  beforeEach(async () => {
    const f = TestBed.createComponent(Host);
    document.body.append(f.nativeElement);
    host = f.componentInstance;
    root = f.nativeElement;
    settle = () => f.whenStable();
    await settle();
    button().click();
    await settle();
  });

  it('选中后只通知，不自己改值', async () => {
    option(1).click();
    await settle();
    expect(host.changes).toEqual(['b']);
    expect(list()).toBeNull();
    expect(button().textContent).toContain('甲');
  });

  it('再次点选当前项只会收起，不会清空', async () => {
    option(0).click();
    await settle();
    expect(host.changes).toEqual([]);
    expect(list()).toBeNull();
  });

  it('按 Esc 收起后，焦点回到下拉框', async () => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        keyCode: 27,
        bubbles: true,
      } as KeyboardEventInit),
    );
    await settle();
    expect(list()).toBeNull();
    expect(document.activeElement).toBe(button());
  });
});
