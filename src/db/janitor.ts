import type { TriageRepository } from "./repository.ts";

export class EphemeralJanitor {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly repo: TriageRepository,
    private readonly intervalMs = 15 * 60_000,
    private readonly onPurge?: (purgedCount: number) => void
  ) {}

  runOnce(): number {
    const purged = this.repo.purgeEphemeralBodies(null, "expired");
    if (purged > 0) {
      try {
        this.repo.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {
        // Ignore checkpoint contention; WAL will checkpoint on next quiet cycle
      }
      this.onPurge?.(purged);
    }
    return purged;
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
