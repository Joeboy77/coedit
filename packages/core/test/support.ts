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

export class ClockScheduler implements Scheduler {
  private time = 0;
  private tasks: { callback: () => void; at: number; cancelled: boolean }[] = [];

  readonly now = (): number => this.time;

  schedule(callback: () => void, delayMs: number): Cancel {
    const task = { callback, at: this.time + delayMs, cancelled: false };
    this.tasks.push(task);
    return () => {
      task.cancelled = true;
    };
  }

  delays(): number[] {
    return this.tasks.filter((task) => !task.cancelled).map((task) => task.at - this.time);
  }

  advance(milliseconds: number): void {
    const target = this.time + milliseconds;
    for (;;) {
      const next = this.tasks
        .filter((task) => !task.cancelled && task.at <= target)
        .sort((first, second) => first.at - second.at)[0];
      if (next === undefined) {
        break;
      }
      next.cancelled = true;
      this.time = next.at;
      next.callback();
    }
    this.time = target;
    this.tasks = this.tasks.filter((task) => !task.cancelled);
  }
}
