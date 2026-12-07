/** the saved transcript rows of one accepted `/model` choice: its acceptance, then the first outcome, so each choice ends once. */
export class ChoiceRecord {
  private state: 'new' | 'accepted' | 'settled' = 'new';
  private saved = false;

  /** `notice` returns whether it saved the row. */
  constructor(
    private readonly label: string,
    private readonly notice: (text: string) => boolean,
  ) {}

  /** the outcome row reached the conversation's history, so no transient notice needs to repeat it. */
  get outcomeSaved(): boolean {
    return this.saved;
  }

  /** the first call writes; a later one, such as the retry after memory recovery, writes nothing. */
  accept(timing?: 'waits' | 'interrupts'): void {
    if (this.state !== 'new') return;

    this.state = 'accepted';

    const next =
      timing === 'waits'
        ? ', waits for running work'
        : timing === 'interrupts'
          ? ', interrupts the current work'
          : '';

    this.notice(`Model choice: ${this.label}${next}`);
  }

  applied(): void {
    this.settle(`Model applied: ${this.label}`);
  }

  canceled(reason: string): void {
    this.settle(`Model choice canceled: ${reason}`);
  }

  /** a route that never waits, such as a change applied during a turn, accepts with its outcome. */
  private settle(text: string): void {
    if (this.state === 'settled') return;

    this.accept();
    this.state = 'settled';
    this.saved = this.notice(text);
  }
}
