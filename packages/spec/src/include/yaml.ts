import {
  Alias, CollectionTag, Document, isAlias, isMap, isNode, isScalar, isSeq, LineCounter, parseDocument, Range,
  Scalar, ScalarTag, Schema, SchemaOptions, stringify, visit, YAMLMap, YAMLParseError, YAMLSeq,
} from 'yaml'
import { stringifyString } from 'yaml/util'
import { isJsExpr, isRawValue } from '../expression.ts'

const RAW = 'tag:yaml.org,2002:raw'

const JsExpr: ScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  identify: isJsExpr,
  resolve: (source) => ({ __jsExpr: source }),
  // quoted like any other string
  stringify: (item, ctx, onComment, onChompKeep) => {
    const scalar = new Scalar((item.value as any).__jsExpr)
    return stringifyString(Object.assign(scalar, { type: item.type }), ctx, onComment, onChompKeep)
  },
}

// an alias of an anchored node resolves to what `onCreate` receives, so it receives the wrapper
class RawSeq extends YAMLSeq {
  toJSON(_?: unknown, ctx?: any): any {
    const result: any = {}
    ctx?.onCreate?.(result)
    result.__rawValue = super.toJSON(_, ctx)
    return result
  }
}

class RawMap extends YAMLMap {
  toJSON(_?: unknown, ctx?: any): any {
    const result: any = {}
    ctx?.onCreate?.(result)
    result.__rawValue = super.toJSON(_, ctx)
    return result
  }
}

const RawSeqTag: CollectionTag = {
  tag: RAW,
  collection: 'seq',
  default: false,
  nodeClass: RawSeq,
  identify: value => isRawValue(value) && Array.isArray(value.__rawValue),
  createNode: (schema: Schema, value: any, ctx: any) => {
    const node = YAMLSeq.from(schema, value.__rawValue, ctx)
    return Object.assign(new RawSeq(schema), node, { tag: RAW })
  },
  resolve: (seq: any) => Object.assign(new RawSeq(), seq),
}

const RawMapTag: CollectionTag = {
  tag: RAW,
  collection: 'map',
  default: false,
  nodeClass: RawMap,
  identify: value => isRawValue(value) && !!value.__rawValue && typeof value.__rawValue === 'object' && !Array.isArray(value.__rawValue),
  createNode: (schema: Schema, value: any, ctx: any) => {
    const node = YAMLMap.from(schema, value.__rawValue, ctx)
    return Object.assign(new RawMap(schema), node, { tag: RAW })
  },
  resolve: (map: any) => Object.assign(new RawMap(), map),
}

const RawScalarTag: ScalarTag = {
  tag: RAW,
  identify: value => isRawValue(value) && (value.__rawValue === null || typeof value.__rawValue !== 'object'),
  resolve: (source) => ({ __rawValue: source }),
  // the tags share a name, so a node carries the unwrapped value and is stringified by its type
  createNode: (_, value: any) => Object.assign(new Scalar(value.__rawValue), { tag: RAW }),
}

export const yamlOptions: SchemaOptions = {
  schema: 'core',
  customTags: [JsExpr, RawSeqTag, RawMapTag, RawScalarTag],
}

export function dumpYaml(data: unknown) {
  return stringify(data, { ...yamlOptions, singleQuote: true })
}

/** JSON is parsed as YAML too, for node ranges and line positions. */
export interface Syntax {
  document: Document
  lines: LineCounter
}

export function parseSyntax(content: string): Syntax {
  const lines = new LineCounter()
  const document = parseDocument(content, { ...yamlOptions, prettyErrors: false, lineCounter: lines })
  return { document, lines }
}

/**
 * The parser accepts an alias without a preceding anchor, which only fails in
 * `toJS()` with an unlocated `ReferenceError`. Nodes are visited in document
 * order, so an anchor is known exactly when it precedes the alias.
 */
export function unresolvedAliases(document: Document) {
  const anchors = new Set<string>()
  const unresolved: Alias[] = []
  visit(document, (_, node) => {
    if (isAlias(node)) {
      if (!anchors.has(node.source)) unresolved.push(node)
    } else if (isNode(node) && node.anchor) {
      anchors.add(node.anchor)
    }
  })
  // every anchor is known once the scan ends
  return unresolved.map((node) => {
    const [start, end] = node.range!
    const message = anchors.has(node.source)
      ? `Alias *${node.source} must follow its anchor`
      : `Unresolved alias: *${node.source}`
    return new YAMLParseError([start, end], 'BAD_ALIAS', message)
  })
}

function keyOf(pair: { key: unknown }) {
  return String(isScalar(pair.key) ? pair.key.value : pair.key)
}

/**
 * Walk `path` from the root of `document`. A mapping that holds only
 * `__rawValue` (a `RawValue` written in JSON) is entered transparently, so
 * that a path addresses the same value in YAML and JSON.
 */
function walk(document: Document, path: PropertyKey[]) {
  let node: unknown = document.contents
  let anchor = isNode(node) ? node.range : undefined
  let complete = true
  for (const key of path) {
    if (isAlias(node)) node = node.resolve(document)
    if (isMap(node) && String(key) !== '__rawValue' && node.items.length === 1 && keyOf(node.items[0]) === '__rawValue') {
      node = node.items[0].value
      if (isAlias(node)) node = node.resolve(document)
    }
    if (isMap(node)) {
      const pair = node.items.find(pair => keyOf(pair) === String(key))
      if (!pair) {
        complete = false
        break
      }
      node = pair.value
      if (isNode(pair.key)) anchor = pair.key.range
    } else if (isSeq(node)) {
      const item = node.items[key as number]
      if (!isNode(item)) {
        complete = false
        break
      }
      node = item
      anchor = item.range
    } else {
      complete = false
      break
    }
  }
  // a value written through an alias is located at its anchor
  if (isAlias(node)) node = node.resolve(document)
  if (isScalar(node)) anchor = node.range
  return { node, anchor, complete }
}

export function seek(document: Document, path: PropertyKey[]): Range | null | undefined {
  return walk(document, path).anchor
}

const isBlank = (char: string) => char === ' ' || char === '\t' || char === '\n' || char === '\r'

const escapes: Record<string, string> = Object.fromEntries([
  '0\0', 'a\x07', 'b\b', 't\t', '\t\t', 'n\n', 'v\v', 'f\f', 'r\r', 'e\x1b',
  '  ', '""', '//', '\\\\', 'N\x85', '_\xa0', 'L\u2028', 'P\u2029',
].map(([key, value]) => [key, value]))

const hexLengths: Record<string, number> = { x: 2, u: 4, U: 8 }

function scanScalar(content: string, node: Scalar) {
  const [start, end] = node.range!
  const units: number[] = []
  let index = start
  let stop = end
  if (node.type === Scalar.BLOCK_LITERAL || node.type === Scalar.BLOCK_FOLDED) {
    index = content.indexOf('\n', start)
    if (index === -1) return units
  } else if (node.type === Scalar.QUOTE_DOUBLE || node.type === Scalar.QUOTE_SINGLE) {
    index += 1
    stop -= 1
  }
  while (index < stop) {
    const char = content[index]
    if (node.type === Scalar.QUOTE_DOUBLE && char === '\\') {
      const next = content[index + 1]
      const length = hexLengths[next]
      let decoded = ''
      if (length) {
        decoded = String.fromCodePoint(parseInt(content.slice(index + 2, index + 2 + length), 16))
      } else if (next in escapes) {
        decoded = escapes[next]
      }
      for (const unit of decoded.split('')) {
        if (!isBlank(unit)) units.push(index)
      }
      index += 2 + (length ?? 0)
    } else if (node.type === Scalar.QUOTE_SINGLE && char === '\'' && content[index + 1] === '\'') {
      units.push(index)
      index += 2
    } else {
      if (!isBlank(char)) units.push(index)
      index += 1
    }
  }
  return units
}

/** The position of the `offset`-th character of the expression `expr` written at `path`. */
export function seekExpr(content: string, document: Document, path: PropertyKey[], expr: string, offset: number) {
  const { complete, ...rest } = walk(document, path)
  let { node } = rest
  // JSON has no tags
  if (complete && isMap(node)) {
    const pair = node.items.find(pair => isScalar(pair.key) && pair.key.value === '__jsExpr')
    if (isScalar(pair?.value)) node = pair.value
  }
  if (!complete || !isScalar(node) || !node.range) return
  const value = isJsExpr(node.value) ? node.value.__jsExpr : node.value
  if (value !== expr) return
  let rank = 0
  let total = 0
  for (let index = 0; index < value.length; index++) {
    if (isBlank(value[index])) continue
    if (index < offset) rank += 1
    total += 1
  }
  const units = scanScalar(content, node)
  if (units.length !== total || rank >= total) return node.range[0]
  return units[rank]
}
