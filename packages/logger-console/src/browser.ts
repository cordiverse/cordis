import { Message } from '@cordisjs/logger'
import { ConsoleExporter as Base } from './shared.js'

export * from './shared.js'

/** Browser console log exporter delegating to `console.log`, `console.warn` and `console.error`. */
export class ConsoleExporter extends Base {
  export(message: Message) {
    const prefix = `[${message.type[0].toUpperCase()}] ${message.name}`
    const method = message.type === 'error' ? 'error' : message.type === 'warn' ? 'warn' : 'log'
    console[method](prefix, ...message.args)
  }
}

export default ConsoleExporter
