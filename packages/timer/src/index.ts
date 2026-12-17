import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context extends Pick<TimerService, 'interval' | 'timeout' | 'throttle' | 'debounce' | 'setTimeout' | 'setInterval'> {
    /**
     * Scoped timer service providing timeout, interval, throttle and debounce helpers.
     * @rename std.timer
     */
    'std:timer': TimerService
  }
}

export type Scheduled<F extends (...args: any[]) => any> =
  & ((...args: Parameters<F>) => void)
  & { dispose: () => void }

/**
 * Service managing context-scoped timers that automatically clear when the calling fiber is disposed.
 * @instance timer
 */
export class TimerService extends Service {
  /** Component constructor of the `std:timer` service. */
  constructor(ctx: Context) {
    super(ctx, 'std:timer')
    ctx[Context.services].mixin('std:timer', ['timeout', 'interval', 'throttle', 'debounce', 'setTimeout', 'setInterval'])
  }

  /**
   * @deprecated use `ctx.timeout()` instead
   * @hidden
   */
  setTimeout(callback: () => void, delay: number) {
    return this.timeout(callback, delay)
  }

  /**
   * @deprecated use `ctx.interval()` instead
   * @hidden
   */
  setInterval(callback: () => void, delay: number) {
    return this.interval(callback, delay)
  }

  /** Invoke `callback` once after `delay` milliseconds, returning a disposer that cancels the timer. */
  timeout(callback: () => void, delay: number): () => void
  /** Resolve after `delay` milliseconds, rejecting if the calling fiber is disposed first. */
  timeout(delay: number): Promise<void>
  timeout(...args: any[]): any {
    const callback = typeof args[0] === 'function' ? args.shift() : undefined
    const delay = args[0] as number
    if (callback) {
      const dispose = this.ctx.effect(() => {
        const timer = setTimeout(() => {
          dispose()
          callback()
        }, delay)
        return () => clearTimeout(timer)
      }, 'ctx.timeout()')
      return dispose
    } else {
      const { promise, resolve, reject } = Promise.withResolvers<void>()
      const dispose = this.ctx.effect(() => {
        const timer = setTimeout(resolve, delay)
        return () => {
          clearTimeout(timer)
          reject(new Error('Context has been disposed'))
        }
      }, 'ctx.timeout()')
      return promise.finally(dispose)
    }
  }

  /** Invoke `callback` repeatedly every `delay` milliseconds, returning a disposer that stops the interval. */
  interval(callback: () => void, delay: number): () => void
  /** Yield every `delay` milliseconds as an async iterator, rejecting pending reads if the calling fiber is disposed. */
  interval<R = any>(delay: number): AsyncIterableIterator<void, R, void>
  interval(...args: any[]): any {
    const callback = typeof args[0] === 'function' ? args.shift() : undefined
    const delay = args[0] as number
    if (callback) {
      return this.ctx.effect(() => {
        const timer = setInterval(callback, delay)
        return () => clearInterval(timer)
      }, 'ctx.interval()')
    } else {
      let done: { kind: 'return'; value: any } | { kind: 'throw'; reason: any } | undefined
      const nextTasks: PromiseWithResolvers<IteratorResult<void>>[] = []
      const dispose = this.ctx.effect(() => {
        const timer = setInterval(() => {
          nextTasks.shift()?.resolve({ done: false, value: undefined })
        }, delay)
        return () => {
          clearInterval(timer)
          if (done) return
          done = { kind: 'throw', reason: new Error('Context has been disposed') }
          for (const task of nextTasks.splice(0)) task.reject(done.reason)
        }
      }, 'ctx.interval()')
      return {
        next: () => {
          if (!done) {
            const task = Promise.withResolvers<IteratorResult<void>>()
            nextTasks.push(task)
            return task.promise
          }
          if (done.kind === 'return') return Promise.resolve({ done: true, value: done.value })
          return Promise.reject(done.reason)
        },
        return: (value) => {
          if (!done) done = { kind: 'return', value }
          for (const task of nextTasks.splice(0)) task.resolve({ done: true, value })
          dispose()
          return Promise.resolve({ done: true, value })
        },
        throw: (reason) => {
          if (!done) done = { kind: 'throw', reason }
          for (const task of nextTasks.splice(0)) task.reject(reason)
          dispose()
          return Promise.resolve({ done: true, value: undefined })
        },
        [Symbol.asyncIterator]() {
          return this
        },
      } satisfies AsyncIterableIterator<void>
    }
  }

  private _schedule(label: string, trigger: (args: any[]) => number | NodeJS.Timeout | undefined) {
    let timer: number | NodeJS.Timeout | undefined
    let isDisposed = false
    const dispose = this.ctx.effect(() => () => {
      isDisposed = true
      clearTimeout(timer)
      timer = undefined
    }, label)
    const wrapper: any = (...args: any[]) => {
      if (isDisposed) return
      clearTimeout(timer)
      timer = undefined
      const next = trigger(args)
      // A re-entering callback may schedule a trailing call before `trigger` returns; keep its handle.
      if (next !== undefined) timer = next
    }
    wrapper.dispose = dispose
    return wrapper
  }

  /**
   * Wrap `callback` so it executes at most once per `delay` milliseconds, scheduling a trailing call unless `noTrailing` is set.
   * @expandType Scheduled
   */
  throttle<F extends (...args: any[]) => any>(callback: F, delay: number, noTrailing?: boolean): Scheduled<F> {
    let lastCall = -Infinity
    const execute = (...args: any[]) => {
      lastCall = performance.now()
      callback(...args)
    }
    return this._schedule('ctx.throttle()', (args) => {
      const now = performance.now()
      const remaining = delay - now + lastCall
      if (remaining <= 0) {
        execute(...args)
      } else if (!noTrailing) {
        return setTimeout(execute, remaining, ...args)
      }
    })
  }

  /**
   * Wrap `callback` so it executes `delay` milliseconds after the most recent invocation.
   * @expandType Scheduled
   */
  debounce<F extends (...args: any[]) => any>(callback: F, delay: number): Scheduled<F> {
    return this._schedule('ctx.debounce()', (args) => {
      return setTimeout(callback, delay, ...args)
    })
  }
}

export default TimerService
