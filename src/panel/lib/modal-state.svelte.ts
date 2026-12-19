// Global modal-open counter so window-level keyboard shortcuts (e.g. the
// Files explorer) can stand down whenever any Modal is open.

let modalOpenCount = $state(0);

/** Register a newly opened modal. Every call must be paired with popModal(). */
export function pushModal(): void {
  modalOpenCount += 1;
}

/** Unregister a closed or destroyed modal (never drops below zero). */
export function popModal(): void {
  modalOpenCount = Math.max(0, modalOpenCount - 1);
}

/** True while at least one Modal is mounted and open. */
export function isAnyModalOpen(): boolean {
  return modalOpenCount > 0;
}

/** Current number of open modals (diagnostics/tests). */
export function getModalOpenCount(): number {
  return modalOpenCount;
}
