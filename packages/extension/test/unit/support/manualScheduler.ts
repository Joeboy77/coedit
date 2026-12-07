import type { Cancel, Scheduler } from '@coedit/core';

interface Task {
  readonly at: number;
  readonly callback: () => void;
}

export class ManualScheduler implements Scheduler {
  private time = 0;
  private readonly tasks = new Set<Task>();

  schedule(callback: () => void, delayMs: number): Cancel {
    const task = { at: this.time + delayMs, callback };
    this.tasks.add(task);
    return () => {
      this.tasks.delete(task);
    };
  }

  get pending(): number {
    return this.tasks.size;
  }

  advance(ms: number): void {
    this.time += ms;
    for (const task of [...this.tasks].sort((first, second) => first.at - second.at)) {
      if (task.at <= this.time && this.tasks.delete(task)) {
        task.callback();
      }
    }
  }
}
