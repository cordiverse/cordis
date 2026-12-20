import { Context, Service } from 'cordis'
import { camelize, defineProperty, Dict } from 'cosmokit'
import { Param, ResolveTypeInit, TypeInit, Types } from './index.ts'
import { Input } from './parser.ts'

export interface CommandConfig {
  unknownNegative?: 'option' | 'string'
  unknownOption?: 'allow' | 'error'
  hidden?: boolean
}

export interface CommandAlias {
  options?: {}
  args?: any[]
}

export type CommandAction<A extends any[] = any[], O extends {} = {}> =
  | ((argv: Argv<A, O>, ...args: A) => string | void | Promise<string | void>)

export interface OptionConfig<T extends TypeInit = TypeInit> {
  type?: T
  default?: any
  descPath?: string
  hidden?: boolean
}

export interface TypedOptionConfig<T extends TypeInit> extends OptionConfig<T> {
  type: T
}

export interface Option extends Omit<OptionConfig, 'type'> {
  source: string
  description: string
  names: string[]
  param?: Param
}

export interface Argv<A extends any[] = any[], O extends {} = {}> {
  args: A
  options: O
  command: Command<A, O>
}

export type TakeUntil<S extends string, D extends string, O extends string = ''> =
  | S extends `${infer C}${infer S}`
  ? C extends D ? [O, S, C] : TakeUntil<S, D, `${O}${C}`>
  : [O, S]

export type ParseParamType<S extends string, D extends string, T> =
  | TakeUntil<S, ':' | D> extends [string, infer S extends string, infer C]
  ? | C extends ':'
    ? | TakeUntil<S, D> extends [infer K extends keyof Types, infer S extends string, D]
      ? [Types[K], S]
      : [] // use [] instead of never
    : C extends D
    ? [T, S]
    : []
  : []

export type ParseOptionType<S extends string, D extends string, T> =
  | ParseParamType<S, D, T> extends [infer T, string]
  ? S extends `..${string}` ? T[] : T
  : never

export type ParseOption<S extends string, T, K extends string = never> =
  | S extends `${infer C}${infer S}`
  ? | C extends ' ' | ',' | '-'
    ? ParseOption<S, T, K>
    : C extends '<'
    ? { [P in K]: ParseOptionType<S, '>', T> }
    : C extends '['
    ? { [P in K]?: ParseOptionType<S, ']', T> }
    : TakeUntil<S, ' ' | ',', C> extends [infer P extends string, infer R extends string, any?]
    ? ParseOption<R, T, K | camelize<P>>
    : never
  : { [P in K]?: boolean }

export type ParseArgument<S extends string, A extends any[] = []> =
  | S extends `${infer C}${infer S}`
  ? | C extends '<'
    ? | ParseParamType<S, '>', string> extends [infer T, infer R extends string]
      ? | S extends `..${string}`
        ? [...A, ...T[]]
        : ParseArgument<R, [...A, T]>
      : never
    : C extends '['
    ? | ParseParamType<S, ']', string> extends [infer T, infer R extends string]
      ? | S extends `..${string}`
        ? [...A, ...T[]]
        : ParseArgument<R, [...A, T?]>
      : never
    : ParseArgument<S, A>
  : A

/** Error thrown when command resolution or argument/option parsing fails. */
export class CliSyntaxError extends Error {
  /** Name of the command being parsed or resolved when the error occurred. */
  command = ''
}

Object.defineProperty(CliSyntaxError.prototype, 'name', {
  value: 'CliSyntaxError',
  writable: true,
  configurable: true,
})

/** Registered command supporting typed arguments, options, aliases and an action handler. */
export class Command<A extends any[] = any[], O extends {} = {}> {
  private _arguments: Param[] = []
  private _optionList = new Set<Option>()
  private _optionDict: Dict<Option | undefined> = Object.create(null)
  private _aliases: Dict<CommandAlias> = Object.create(null)
  private _action?: CommandAction

  /** Human-readable summary displayed in help output. */
  description: string
  /** Remove this command and its aliases from the CLI service. */
  dispose: () => void

  constructor(
    private ctx: Context.Inject<'std:cli'>,
    name: string,
    source: string,
    desc: string,
    /** Configuration options for this command. */
    public config: CommandConfig,
  ) {
    defineProperty(this, Service.tracker, {
      property: 'ctx',
    })
    this.description = desc
    const self = this
    this.dispose = ctx.effect(function* () {
      const commands = ctx.std.cli['_commands']
      commands.add(self)
      yield () => commands.delete(self)
      self._aliases[name] = {}
      ctx.std.cli['_aliases'][name] = self
      yield () => {
        for (const name in self._aliases) {
          delete ctx.std.cli['_aliases'][name]
        }
      }
    })
  }

  /** Register an alias for this command with optional preset arguments and options. */
  alias(name: string, alias: CommandAlias) {
    const self = this
    return this.ctx.effect(function* () {
      self._aliases[name] = alias
      yield () => delete self._aliases[name]
      if (name.startsWith('.')) return
      self.ctx.std.cli['_aliases'][name] = self
      yield () => delete self.ctx.std.cli['_aliases'][name]
    })
  }

  /**
   * Declare an option on this command (e.g. `'-f, --force'` or `'--port <port:posint>'`).
   * Throws a `TypeError` if the option syntax is invalid or duplicates an existing option name.
   */
  option<S extends string, const T extends TypeInit = undefined>(
    def: S,
    config?: OptionConfig<T>,
  ): Command<A, O & ParseOption<S, ResolveTypeInit<T>>>

  option<S extends string, const T extends TypeInit = undefined>(
    def: S,
    desc: string,
    config?: OptionConfig<T>,
  ): Command<A, O & ParseOption<S, ResolveTypeInit<T>>>

  option(source: string, ...args: [OptionConfig?] | [string, OptionConfig?]) {
    const description = typeof args[0] === 'string' ? args.shift() as string : ''
    const { type, ...rest } = (args[0] || {}) as OptionConfig
    let def = source.trimStart()
    let cap: RegExpExecArray | null
    const names: string[] = []
    while ((cap = /^(-+)([^\s,<\[]+)[,\s]*/.exec(def))) {
      if (cap[2].length > 1 && cap[1] === '-') {
        throw new TypeError('invalid option name')
      }
      def = def.slice(cap.index + cap[0].length)
      names.push(camelize(cap[2]))
    }
    const params = this.ctx.std.cli['parseParams'](def, 'option')
    if (params.length > 1) {
      throw new TypeError('option accepts at most one argument')
    }
    const param = params[0]
    if (type) {
      if (!param) {
        throw new TypeError('option with type requires argument')
      }
      Object.assign(param, this.ctx.std.cli['parseType'](type))
    }
    const option: Option = {
      ...rest,
      names,
      source,
      description,
      param,
    }
    const conflicts = names.filter(name => this._optionDict[name])
    if (conflicts.length) {
      throw new TypeError(`duplicate option: ${conflicts.join(', ')}`)
    }
    const self = this
    this.ctx.effect(function* () {
      self._optionList.add(option)
      yield () => self._optionList.delete(option)
      for (const name of names) {
        self._optionDict[name] = option
      }
      yield () => {
        for (const name of names) {
          delete self._optionDict[name]
        }
      }
    })
    return this
  }

  /**
   * Parse positional arguments and options from `input` against this command's declarations.
   * Throws a `CliSyntaxError` on unknown options or missing/excess arguments.
   */
  parse(input: Input, args: any[] = [], options: Dict = {}): Argv {
    let variadic: Param | undefined
    let option: Option | undefined
    let names: string | string[]
    let quotes: [string, string] | undefined
    // the values of the options given by an alias preset, keyed by the option name,
    // unless the input sets them
    const _options: Dict = Object.create(null)
    for (const [name, value] of Object.entries(options)) {
      const option = this._optionDict[name]
      if (option) _options[option.source] = value
    }

    const isParam = (content: string) => {
      return content[0] !== '-'
        || quotes
        || (+content) * 0 === 0 && this.config.unknownNegative !== 'option' && !this._optionDict[content.slice(1)]
    }

    while (!input.isEmpty()) {
      // variadic argument
      const param = this._arguments[args.length] || variadic
      if (param?.variadic) variadic = param

      // greedy argument
      if (param?.greedy) {
        args.push(param.parse(input.drain()))
        break
      }

      // normal argument
      // 1. tokens not starting with `-`
      // 2. quoted tokens
      // 3. numeric tokens, unless `unknownNegative` reserves negatives for options
      //    or the token matches a known option name
      let { content, quotes } = input.next()
      if (isParam(content)) {
        if (!param) throw new CliSyntaxError('too many arguments')
        args.push(param.parse(content))
        continue
      }

      // find -
      let i = 0
      for (; i < content.length; ++i) {
        if (content.charCodeAt(i) !== 45) break
      }

      // find =
      let j = i + 1
      for (; j < content.length; j++) {
        if (content.charCodeAt(j) === 61) break
      }

      const name = content.slice(i, j)
      names = i > 1 ? [camelize(name)] : name
      content = content.slice(++j)

      // peak parameter from next token
      quotes = undefined
      if (!content) {
        option = this._optionDict[names[names.length - 1]]
        if (option) {
          if (option.param?.greedy) {
            content = input.drain()
          } else if (option.param) {
            const token = input.next()
            content = token.content
            quotes = token.quotes
          }
        } else if (
          i > 1
          && name.startsWith('no-')
          && (option = this._optionDict[camelize(name.slice(3))])
        ) {
          // explicit set undefined to skip default
          _options[option.source] = undefined
          continue
        } else if (!input.isEmpty() && this.config.unknownOption === 'allow') {
          const token = input.next()
          if (isParam(token.content)) {
            content = token.content
            quotes = token.quotes
          } else {
            input.unshift(token)
          }
        }
      }

      // handle each name
      for (let j = 0; j < names.length; j++) {
        const name = names[j]
        const option = this._optionDict[name]
        const _content = j === names.length - 1 ? content : ''
        if (option) {
          const value = option.param ? option.param.parse(_content) : true
          if (option.param?.variadic) {
            (_options[option.source] ??= []).push(value)
          } else {
            _options[option.source] = value
          }
        } else if (this.config.unknownOption === 'allow') {
          options[name] = j === names.length - 1 || quotes ? _content : true
        } else {
          throw new CliSyntaxError(`unknown option: "${name}"`)
        }
      }
    }

    // check argument count
    const requiredArgs = this._arguments.filter(arg => arg.required)
    if (args.length < requiredArgs.length) {
      const extra = requiredArgs.slice(args.length)
      throw new CliSyntaxError(`missing arguments: ${extra.map(arg => `"${arg.name}"`).join(', ')}`)
    }

    // assign option values with default
    const missing: string[] = []
    for (const option of this._optionList) {
      let value = _options[option.source]
      if (value === undefined && !(option.source in _options)) {
        value = option.default
      }
      if (value === undefined) {
        if (option.param?.required) missing.push(option.source)
        continue
      }
      for (const name of option.names) {
        options[name] = value
      }
    }
    if (missing.length) {
      throw new CliSyntaxError(`missing options: ${missing.map(source => `"${source}"`).join(', ')}`)
    }

    return { args, options, command: this }
  }

  /**
   * The preset arguments and options registered for the alias `name`.
   * @internal
   */
  _aliasPreset(name: string) {
    return this._aliases[name]
  }

  /** Set the handler invoked when this command executes. */
  action(action: CommandAction<A, O>) {
    this._action = action as any
  }

  /** Invoke this command's action handler with parsed `argv`. */
  async execute(argv: Argv<A, O>) {
    return this._action?.(argv, ...argv.args)
  }
}
