export interface Clock {
  now(): number;
}

export function createClock(now: () => number): Clock {
  return { now };
}

export const systemClock: Clock = createClock(() => Date.now());
