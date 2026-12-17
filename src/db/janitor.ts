import type { TriageRepository } from "./repository.ts";

export class EphemeralJanitor {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly repo: TriageRepository,
    private readonly intervalMs = 15 * 60_000
  ) {}

  runOnce(): number {
    return this.repo.purgeEphemeralBodies(null, "expired");
  }

  start(): void {
    this.runOnce();
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.runOnce();
      } catch {
        // Keep janitor resilient if DB is briefly busy
      }
    }, this.intervalMs);
    if (typeof this.timer === "object" && "unref" in this.timer) {
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
