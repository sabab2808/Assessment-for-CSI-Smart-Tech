import { decide, type Input, type State } from "../domain/engine.js";
import { save } from "../infra/database.js";
export class JunctionActor {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    public state: State,
    private autoAck = false,
  ) {}
  run(
    input: Input,
    now = Date.now(),
    processedEventId?: string,
    onDuplicate?: (duplicate: boolean) => void,
    command?: { commandId: string; payload: unknown },
  ): Promise<State> {
    const p = this.tail.then(async () => {
      let result = decide(this.state, input, now);
      if (processedEventId) {
        if (!save(result.state, processedEventId, command)) {
          onDuplicate?.(true);
          return this.state;
        }
        onDuplicate?.(false);
      } else save(result.state, undefined, command);
      this.state = result.state;
      let followUps = 0;
      while (this.autoAck && result.effects.length && followUps++ < 8) {
        result = decide(
          this.state,
          {
            type: "ACK",
            commandId: result.effects[0].commandId,
            result: "ACK",
          },
          now,
        );
        save(result.state);
        this.state = result.state;
      }
      return this.state;
    });
    this.tail = p.catch(() => {});
    return p as Promise<State>;
  }
}
