import type { Cancel, Scheduler } from '@coedit/core';

interface Task {
  readonly id: number;
  readonly dueAt: number;
  readonly callback: () => void;
}

export class ManualScheduler implements Scheduler {
  private now = 0;
  private nextId = 0;
  private tasks: Task[] = [];

  get pending(): number {
    return this.tasks.length;
  }

  schedule(callback: () => void, delayMs: number): Cancel {
    const task = { id: this.nextId, dueAt: this.now + delayMs, callback };
    this.nextId += 1;
    this.tasks.push(task);
    return () => {
      this.tasks = this.tasks.filter((candidate) => candidate.id !== task.id);
    };
  }

  advance(milliseconds: number): void {
    const until = this.now + milliseconds;
    for (;;) {
      const next = this.nextDue(until);
      if (next === undefined) {
        break;
      }
      this.tasks = this.tasks.filter((candidate) => candidate.id !== next.id);
      this.now = next.dueAt;
      next.callback();
    }
    this.now = until;
  }

  runAll(): void {
    while (this.tasks.length > 0) {
      const latest = Math.max(...this.tasks.map((task) => task.dueAt));
      this.advance(Math.max(0, latest - this.now));
    }
  }

  private nextDue(until: number): Task | undefined {
    return this.tasks
      .filter((task) => task.dueAt <= until)
      .sort((first, second) => first.dueAt - second.dueAt || first.id - second.id)[0];
  }
}
