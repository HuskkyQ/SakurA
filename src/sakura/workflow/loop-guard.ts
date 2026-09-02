export const DEFAULT_MAX_TURNS = 40;
export const DEFAULT_MAX_DURATION_MS = 10 * 60 * 1000;

export interface LoopGuardOptions {
  maxTurns: number;
  maxDurationMs: number;
  now?: () => number;
}

export function getLoopGuardOptions(env: NodeJS.ProcessEnv = process.env): LoopGuardOptions {
  return {
    maxTurns: readPositiveInteger(env.SAKURA_MAX_TURNS, DEFAULT_MAX_TURNS),
    maxDurationMs: readPositiveInteger(env.SAKURA_MAX_DURATION_MS, DEFAULT_MAX_DURATION_MS),
  };
}

export class LoopGuard {
  private readonly now: () => number;
  private startedAt: number | undefined;
  private turns = 0;

  constructor(private readonly options: LoopGuardOptions) {
    if (!Number.isInteger(options.maxTurns) || options.maxTurns < 1) throw new Error("maxTurns must be a positive integer");
    if (!Number.isInteger(options.maxDurationMs) || options.maxDurationMs < 1) throw new Error("maxDurationMs must be a positive integer");
    this.now = options.now ?? Date.now;
  }

  start(): void {
    this.startedAt = this.now();
    this.turns = 0;
  }

  beginTurn(): string | undefined {
    if (this.startedAt === undefined) this.start();
    if (this.now() - this.startedAt! >= this.options.maxDurationMs) return "maximum runtime exceeded";
    if (this.turns >= this.options.maxTurns) return "maximum turns exceeded";
    this.turns += 1;
    return undefined;
  }

  stop(): void {
    this.startedAt = undefined;
    this.turns = 0;
  }
}

function readPositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
