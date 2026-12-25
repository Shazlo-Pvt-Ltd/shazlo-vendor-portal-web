// Two functions the mock API library (msw) calls and browsers before Chrome 120 and Safari 17.4 do
// not have. Without them the demo is a blank page on a phone that no longer gets updates; the app
// itself runs there. Demo builds only: ./browser imports this first, and nothing else does.
type Settled<T> = { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void; reject: (reason?: unknown) => void }

/** Promise as newer browsers have it. The app's own code is typed without it, so it cannot use it by accident. */
export const NewerPromise = Promise as PromiseConstructor & { withResolvers: <T>() => Settled<T> }

NewerPromise.withResolvers ??= <T>() => {
  let resolve!: Settled<T>['resolve']
  let reject!: Settled<T>['reject']
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

URL.canParse ??= (url, base) => {
  try {
    return Boolean(new URL(url, base))
  } catch {
    return false
  }
}
