/** Freshness for direct position and input derivatives on the performance clock. */
export const DIRECT_SAMPLE_WINDOW_MS = 80

export type Sample = { readonly time: number; readonly value: number }

export function recentVelocity(
  previous: Sample | undefined,
  last: Sample | undefined,
  now: number,
) {
  if (
    !previous ||
    !last ||
    now - last.time >= DIRECT_SAMPLE_WINDOW_MS ||
    last.time <= previous.time
  ) {
    return 0
  }

  return (last.value - previous.value) / (last.time - previous.time)
}

/** Accepts a direct sample while keeping caller-specific same-time history. */
export function acceptedSample<T extends Sample>(
  history: { readonly last?: T; readonly previous?: T },
  value: number,
  time: number,
  reset = false,
  sameTimeUsesPrevious = false,
) {
  const last = history.last
  const expired = !last || time - last.time >= DIRECT_SAMPLE_WINDOW_MS

  if (!reset && !expired && last.value === value) {
    return undefined
  }

  return {
    last: { value, time },
    previous:
      reset || expired
        ? undefined
        : sameTimeUsesPrevious && last.time === time
          ? history.previous
          : last,
  }
}
