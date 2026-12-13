import { Context } from 'cordis'
import { BuildFailure } from 'esbuild'
import { codeFrameColumns } from '@babel/code-frame'
import { readFileSync } from 'node:fs'

function isBuildFailure(e: any): e is BuildFailure {
  return Array.isArray(e?.errors) && e.errors.length > 0 && e.errors.every((error: any) => error?.text)
}

export function handleError(ctx: Context, e: any) {
  if (!isBuildFailure(e)) {
    ctx.get('std:logger')?.warn(e)
    return
  }

  for (const error of e.errors) {
    if (!error.location) {
      ctx.get('std:logger')?.warn(error.text)
      continue
    }
    try {
      const { file, line, column } = error.location
      const source = readFileSync(file, 'utf8')
      const formatted = codeFrameColumns(source, {
        start: { line, column },
      }, {
        highlightCode: true,
        message: error.text,
      })
      ctx.get('std:logger')?.warn(`File: ${file}:${line}:${column}\n` + formatted)
    } catch (e) {
      ctx.get('std:logger')?.warn(e)
    }
  }
}
