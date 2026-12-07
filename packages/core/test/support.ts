import type { Cancel, Scheduler } from '../src/scheduler.js';

export class StepScheduler implements Scheduler {
  private tasks: { callback: () => void; delayMs: number; cancelled: boolean }[] = [];

  get pending(): number {
    return this.tasks.filter((task) => !task.cancelled).length;
  }

  get lastDelay(): number | undefined {
    return this.tasks.at(-1)?.delayMs;
  }

  schedule(callback: () => void, delayMs: number): Cancel {
    const task = { callback, delayMs, cancelled: false };
    this.tasks.push(task);
    return () => {
      task.cancelled = true;
    };
  }

  runAll(): void {
    const tasks = this.tasks.splice(0);
    for (const task of tasks) {
      if (!task.cancelled) {
        task.callback();
      }
    }
  }
}
