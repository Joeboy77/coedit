export type Cancel = () => void;

export interface Scheduler {
  schedule(callback: () => void, delayMs: number): Cancel;
}

export const timerScheduler: Scheduler = {
  schedule: (callback, delayMs) => {
    const handle = setTimeout(callback, delayMs);
    return () => {
      clearTimeout(handle);
    };
  },
};
