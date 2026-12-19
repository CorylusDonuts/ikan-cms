// Transient toast notifications (Svelte 5 runes).
import { errorMessage } from './format.ts';

export type ToastKind = 'info' | 'success' | 'error';

export type ToastItem = {
  id: number;
  message: string;
  kind: ToastKind;
};

let nextId = 1;
let items = $state<ToastItem[]>([]);
const timers = new Map<number, ReturnType<typeof setTimeout>>();

export const toastStore = {
  get items(): ToastItem[] {
    return items;
  },
};

export function dismissToast(id: number): void {
  const timer = timers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(id);
  }
  items = items.filter((item) => item.id !== id);
}

export function toast(message: string, kind: ToastKind = 'info', durationMs?: number): number {
  const id = nextId++;
  items = [...items, { id, message, kind }];
  const timeout = durationMs ?? (kind === 'error' ? 7000 : 4000);
  if (timeout > 0) {
    const timer = setTimeout(() => {
      dismissToast(id);
    }, timeout);
    timers.set(id, timer);
  }
  return id;
}

export function toastError(err: unknown): number {
  return toast(errorMessage(err), 'error');
}
