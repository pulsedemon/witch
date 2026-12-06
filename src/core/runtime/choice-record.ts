/** the saved transcript rows of one accepted `/model` choice: its acceptance, then the first outcome, so each choice ends once. */
export class ChoiceRecord {
  private accepted = false;
  private settled = false;

  constructor(
    private readonly label: string,
    private readonly notice: (text: string) => void,
  ) {}

  /** the first call writes; a later one, such as the retry after memory recovery, writes nothing. */
  accept(timing?: 'waits' | 'interrupts'): void {
    if (this.accepted) return;

    this.accepted = true;

    const next =
      timing === 'waits'
        ? ', waits for running work'
        : timing === 'interrupts'
          ? ', interrupts the current work'
          : '';

    this.notice(`Model choice: ${this.label}${next}`);
  }

  applied(): void {
    if (this.settle()) this.notice(`Model applied: ${this.label}`);
  }

  canceled(reason: string): void {
    if (this.settle()) this.notice(`Model choice canceled: ${reason}`);
  }

  /** a route that never waits, such as a change applied during a turn, accepts with its outcome. */
  private settle(): boolean {
    if (this.settled) return false;

    this.accept();
    this.settled = true;

    return true;
  }
}
