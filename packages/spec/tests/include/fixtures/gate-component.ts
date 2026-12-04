declare global {
  /** Complete the pending load of `gate-component`. */
  // eslint-disable-next-line no-var
  var openGateComponent: (() => void) | undefined
}

export const name = 'gate-component'

// not a `function`, which would be constructed as a class
export const apply = () => new Promise<void>((resolve) => {
  globalThis.openGateComponent = resolve
})
