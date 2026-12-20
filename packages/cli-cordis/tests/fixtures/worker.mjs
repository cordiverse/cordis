// A worker that follows the IPC protocol of the daemon according to the scenario in `argv[2]`.

function send(message) {
  return new Promise(resolve => process.send(message, resolve))
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function beat() {
  return setInterval(() => send({ type: 'heartbeat' }), 50)
}

const scenarios = {
  // never sends a heartbeat
  async silent() {
    setInterval(() => {}, 1000)
  },
  async exit() {
    await sleep(50)
    process.exit(0)
  },
  async crash() {
    beat()
    await sleep(100)
    process.exit(1)
  },
  // sends heartbeats for longer than the heartbeat timeout
  async alive() {
    beat()
    await sleep(600)
    process.exit(0)
  },
  // is killed by a signal from outside the parent process
  async kill() {
    beat()
    await sleep(50)
    process.kill(process.pid, 'SIGKILL')
  },
  // reports its exit, and takes longer than the heartbeat timeout to exit without heartbeats
  async unload() {
    await sleep(50)
    await send({ type: 'exit' })
    await sleep(500)
    process.exit(0)
  },
  // reports its exit, and then blocks its event loop
  async block() {
    beat()
    await sleep(50)
    await send({ type: 'exit' })
    const end = Date.now() + 5000
    while (Date.now() < end);
    process.exit(0)
  },
}

// Fail before announcing startup so the supervisor does not retry an unexpected fork.
const scenario = scenarios[process.argv[2]]
if (!scenario) throw new Error(`Unknown scenario: ${process.argv[2]}`)
await send({ type: 'start' })
await scenario()
