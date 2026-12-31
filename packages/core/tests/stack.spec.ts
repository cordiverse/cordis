import { describe, expect, it } from 'vitest'
import { Context, FiberState, ValidationError } from '../src/index.ts'
import { captureErrors, schema } from './utils.ts'

const site = '    at component (app.yml:1:3)'
const options = { getStack: () => [site] }

function fail(): never {
  throw new Error('boom')
}

describe('component error stacks', () => {
  it('captures the caller of use even with a single frame', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    function register() {
      const previous = Error.stackTraceLimit
      try {
        Error.stackTraceLimit = 1
        // Limit the registration stack, not the stack of the component error.
        return ctx.use(fail, undefined, { async config() {} })
      } finally {
        Error.stackTraceLimit = previous
      }
    }
    const fiber = register()
    await fiber.settle()
    expect(errors[0].error.stack).toMatch(/at (?:new )?fail .*\n    at register /)
  })

  it.each(['plugin', 'inject'] as const)('keeps %s in the call chain leading to use', async (method) => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    function register() {
      return method === 'inject' ? ctx.inject([], fail) : ctx.plugin(fail)
    }
    await register().settle()
    expect(errors[0].error.stack).toMatch(new RegExp(`at .*${method} .*\\n    at register `))
  })

  it('keeps the inner registration when an async failure escapes to another fiber', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    const fiber = ctx.use(async function parent(ctx) {
      await ctx.use(async function child() {
        await Promise.resolve()
        fail()
      })
    }, undefined, options)
    await fiber.settle()
    expect(errors).toHaveLength(2)
    const error = errors[0].error
    await expect(fiber).rejects.toBe(error)
    expect(error.stack).toMatch(/at child [\s\S]*\n    at parent /)
    expect(error.stack).not.toContain('__cordis_boundary__')
    expect(error.stack).not.toContain(site)
  })

  it('preserves the user frames around an effect', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    const fiber = ctx.use({
      apply(ctx) {
        ctx.effect(() => fail())
      },
    }, undefined, options)
    await fiber.settle()
    expect(errors[0].error.stack).toMatch(/at fail .*\n[\s\S]*at apply .*\n    at component /)
  })

  it('keeps the caller of a manually reverted effect', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    const fiber = ctx.use({
      apply(ctx) {
        const dispose = ctx.effect(() => fail)
        dispose()
      },
    }, undefined, options)
    await fiber.settle()
    expect(errors[0].error.stack).toMatch(/at fail [\s\S]*at apply .*\n    at component /)
  })

  it('locates a nested effect disposer when the unload boundary is visible', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    const fiber = ctx.use(ctx => ctx.effect(() => ctx.effect(() => fail)), undefined, options)
    await fiber
    const previous = Error.stackTraceLimit
    try {
      Error.stackTraceLimit = Infinity
      await fiber.dispose()
    } finally {
      Error.stackTraceLimit = previous
    }
    expect(errors[0].error.stack).toMatch(/at fail [\s\S]*\n    at component /)
  })

  it('leaves a stack without a boundary untouched when an awaited effect fails', async () => {
    const ctx = new Context()
    const reason = new Error('boom')
    const original = reason.stack
    const fiber = ctx.use(async (ctx) => {
      await ctx.effect(async () => { throw reason })
    }, undefined, options)
    await expect(fiber).rejects.toBe(reason)
    expect(reason.stack).toBe(original)
  })

  it('trims asynchronous cleanup even without a registration site', async () => {
    const ctx = new Context()
    let failure!: Error
    ctx.effect(() => async function cleanup() {
      await Promise.resolve()
      failure = new Error('cleanup')
      throw failure
    })
    await ctx.fiber.dispose()
    expect(failure.stack).toContain('at cleanup ')
    expect(failure.stack).not.toContain('__cordis_boundary__')
  })

  it('uses the registration site for initial and replacement validation', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    const invalid = { apply() {}, Config: schema(() => ({ issues: [{ message: 'bad' }] })) }
    const initial = ctx.use(invalid, undefined, options)
    await initial.settle()
    const active = () => {}
    const fiber = ctx.use(active, undefined, options)
    await fiber
    ctx[Context.components].replace(active, invalid)
    await fiber.settle()
    expect(errors).toHaveLength(2)
    for (const { error } of errors) {
      expect(error).toBeInstanceOf(ValidationError)
      expect(error.stack).toBe(`ValidationError: invalid config:\n  - bad\n${site}`)
    }
  })

  it('rejects with the original validation error at the update call site without reporting it', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    let failure!: Error
    const fiber = ctx.use({
      apply() {},
      Config: schema(async function check(value) {
        if (!value) return { value }
        await Promise.resolve()
        failure = new Error('invalid')
        throw failure
      }),
    }, undefined, options)
    await fiber
    function submit() {
      return fiber.update(1)
    }
    const error = await submit().catch(reason => reason)
    expect(error).toBe(failure)
    expect(error.stack).toMatch(/at .*check [\s\S]*\n    at submit /)
    expect(error.stack).not.toContain(site)
    expect(error.stack).not.toContain('__cordis_boundary__')
    expect(fiber.state).toBe(FiberState.ACTIVE)
    expect(errors).toHaveLength(0)
  })

  it('retains each pending update site across replacement', async () => {
    const ctx = new Context()
    const pending = Promise.withResolvers<{ value: unknown }>()
    const active = { apply() {}, Config: schema(value => value ? pending.promise : { value }) }
    const fiber = ctx.use(active, 0, options)
    await fiber
    const requests = ['first', 'second'].map(name => fiber.update(name, {
      getStack: () => [`    at ${name}`],
    }))
    ctx[Context.components].replace(active, {
      apply() {},
      Config: schema(value => value ? { issues: [{ message: 'bad' }] } : { value }),
    })
    await expect(requests[0]).rejects.toMatchObject({ stack: 'ValidationError: invalid config:\n  - bad\n    at first' })
    await expect(requests[1]).rejects.toMatchObject({ stack: 'ValidationError: invalid config:\n  - bad\n    at second' })
    pending.resolve({ value: 1 })
    await fiber
  })

  it('locates listener and cleanup failures after an update is accepted', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    const fiber = ctx.use((ctx) => {
      ctx.fiber.on('update', () => fail())
      return () => fail()
    }, undefined, options)
    await fiber
    await fiber.update(1, { getStack: () => ['    at update'] })
    await fiber.settle()
    expect(errors).toHaveLength(2)
    for (const { error } of errors) {
      expect(error.stack).toMatch(/at fail .*\n    at .*stack.spec.ts[\s\S]*\n    at component /)
    }
  })

  it('keeps the update listener chain before the registration site', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    const fiber = ctx.use((ctx) => {
      ctx.fiber.on('update', function outer(_, next) { return next() })
      ctx.fiber.on('update', function inner() { throw new Error('boom') })
    }, undefined, options)
    await fiber
    await fiber.update(1)
    await fiber.settle()
    expect(errors[0].error.stack).toMatch(/at .*inner [\s\S]*at .*outer [\s\S]*at component /)
  })

  it('locates a rejection after an update listener suspends', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    const fiber = ctx.use((ctx) => {
      ctx.fiber.on('update', async () => {
        await Promise.resolve()
        fail()
      })
    }, undefined, options)
    await fiber
    await fiber.update(1)
    await fiber.settle()
    expect(errors[0].error.stack).toMatch(/at fail [\s\S]*at component /)
  })

  it('preserves the failure when reading its stack throws', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    const reason = { get stack() { return fail() } }
    const fiber = ctx.use(() => { throw reason }, undefined, options)
    await expect(fiber).rejects.toBe(reason)
    expect(errors[0].error).toBe(reason)
  })

  it('preserves the original failure when rewriting its stack throws', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    const reason = Object.defineProperty(new Error('boom'), 'stack', { value: 'Error: boom', writable: false })
    const fiber = ctx.use(() => { throw reason }, undefined, options)
    await expect(fiber).rejects.toBe(reason)
    expect(fiber.state).toBe(FiberState.FAILED)
    expect(errors[0].error).toBe(reason)
  })

  it('preserves the failure when the registration site cannot be read', async () => {
    const ctx = new Context()
    const errors = captureErrors(ctx)
    let reason!: Error
    const fiber = ctx.use(() => {
      reason = new Error('boom')
      throw reason
    }, undefined, { getStack: fail })
    await fiber.settle()
    await expect(fiber).rejects.toBe(reason)
    expect(errors[0].error).toBe(reason)
  })
})
