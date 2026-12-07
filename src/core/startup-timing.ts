export interface StartupStep {
  step: string;
  ms: number;
}

/** how long each startup step took, in order; the first mark measures from process start, so it covers module loading. */
export class StartupTiming {
  readonly steps: StartupStep[] = [];
  private last = 0;

  mark(step: string): void {
    const now = performance.now();
    this.steps.push({ step, ms: Math.round(now - this.last) });
    this.last = now;
  }
}
