import { describe, expect, it } from 'vitest'
import { evaluate, ExprTrace, interpolate, isJsExpr, isRawValue } from '../src/expression.ts'

describe('expression evaluation', () => {
  const trace: ExprTrace = {
    label: 'disabled',
    locate: () => ({ filename: '/app/components.yml', line: 1, column: 1 }),
    getStack: () => ['    at a (/app/components.yml:1:1)'],
  }

  function thrown(ctx: object, expr: string) {
    try {
      evaluate(ctx, expr, trace)
    } catch (error) {
      return error
    }
    throw new Error('expected the expression to throw')
  }

  it('returns a frozen error as it was thrown', () => {
    const error = Object.freeze(new Error('boom'))
    expect(thrown({ error }, 'throw error')).toBe(error)
  })

  it('leaves a shared object untouched by every throw', () => {
    const shared = {}
    expect(thrown({ shared }, 'throw shared')).toBe(shared)
    expect(Reflect.ownKeys(shared)).toEqual([])
  })

  it('returns a thrown primitive as it was thrown', () => {
    expect(thrown({}, 'throw "boom"')).toBe('boom')
  })

  it('relocates the frames of the error to the expression', () => {
    const error = thrown({}, 'foo') as Error
    expect(error).toBeInstanceOf(ReferenceError)
    expect(error.stack).toBe([
      'ReferenceError: foo is not defined',
      '    at disabled (/app/components.yml:1:1)',
      '    at a (/app/components.yml:1:1)',
    ].join('\n'))
  })

  it('relocates syntax errors to the expression', () => {
    const error = thrown({}, '1 +') as Error
    expect(error).toBeInstanceOf(SyntaxError)
    expect(error.stack).toContain('    at disabled (/app/components.yml:1:1)')
  })

  it('interpolates nested values and unwraps raw values by reference without evaluating them', () => {
    const rawList = [{ disabled: { __jsExpr: 'doesNotExist.value' } }]
    expect(isRawValue({ __rawValue: rawList })).toBe(true)
    expect(isJsExpr({ __jsExpr: '1' })).toBe(true)

    const result = interpolate({ n: 2 }, {
      computed: { __jsExpr: 'n + 1' },
      items: [{ __jsExpr: 'n * 2' }, { __rawValue: rawList }],
      raw: { __rawValue: rawList },
    }, [])

    expect(result.computed).toBe(3)
    expect(result.items[0]).toBe(4)
    expect(result.items[1]).toBe(rawList)
    expect(result.raw).toBe(rawList)
  })
})
