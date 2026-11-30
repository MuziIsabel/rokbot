class BoxSecretsApplier {
  async runApplyLoop(ctx) {
    if (this.isApplying || this.isStopped) return;
    this.isApplying = true;
    try {
      let attempt2 = 0;
      while (this.appliedGeneration < this.desiredGeneration && !this.isStopped) {
        const generation = this.desiredGeneration;
        const boxLosses = this.boxLosses;
        try {
          await this.applyToBox(ctx, {
            env: buildBoxSecretsEnv(effectiveBoxSecrets(this.desired)),
            replace: true
          });
          if (boxLosses !== this.boxLosses) continue;
          this.appliedGeneration = generation;
          this.lastAppliedAtMs = Date.now();
          attempt2 = 0;
          this.notifyApplied();
        } catch (error64) {
          if (error64 instanceof BoxEnvironmentSyncUnsupportedError) {
            this.isStopped = true;
            this.log("box secrets: this box has no environment sync; giving up");
            return;
          }
          attempt2 += 1;
          this.log(`box secrets: apply failed (attempt ${attempt2}); retrying`);
          const retry = this.retryPolicy.schedule(attempt2, this.stopSignal.signal);
          try {
            await retry.elapsed;
          } catch (error65) {
            if (this.isStopped) return;
            throw error65;
          } finally {
            retry.dispose();
          }
        }
      }
    } finally {
      this.isApplying = false;
      this.notifyApplied();
    }
  }
  notifyApplied() {
    const waiters = this.appliedWaiters;
    this.appliedWaiters = [];
    for (const waiter of waiters) waiter();
  }
  async waitForGeneration(key, signal) {
    return { key, signal };
  }
  notifyApplied() {
    const waiters = this.appliedWaiters;
    this.appliedWaiters = [];
    for (const waiter of waiters) waiter();
  }
}
