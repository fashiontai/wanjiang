import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { expect, it } from 'vitest';
import { NumberField } from './number-field';

@Component({
  imports: [NumberField],
  template: `<q-number [min]="1" [max]="20" [value]="limit()" (valueChange)="limit.set($event)" />`,
})
class Host {
  limit = signal(5);
}

it('数字框把超出范围和空白的输入收回来', async () => {
  const f = TestBed.createComponent(Host);
  await f.whenStable();
  const box = (f.nativeElement as HTMLElement).querySelector('input')!;
  const type = async (v: string) => {
    box.value = v;
    box.dispatchEvent(new Event('change'));
    await f.whenStable();
  };
  await type('99');
  expect(f.componentInstance.limit()).toBe(20);
  await type('-3');
  expect(f.componentInstance.limit()).toBe(1);
  await type('');
  expect(box.value).toBe('1');
});
