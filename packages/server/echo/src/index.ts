import { defineComponent } from 'cordis'
import type {} from '@cordisjs/server'
import z from 'schemastery'

namespace Echo {
  export interface Config {}
}

const Config: z<Echo.Config> = z.object({})

/** Echo incoming HTTP POST bodies and WebSocket messages on `std:server`. */
const Echo = defineComponent({
  name: 'server:echo',
  inject: ['std:server'],
  Config,
  apply(ctx) {
    ctx.std.server.post('', async (req, res) => {
      const type = req.headers.get('content-type')
      if (type) res.headers.set('content-type', type)
      res.body = req.body
    })

    ctx.std.server.ws('', async (req, accept) => {
      const ws = await accept()
      ws.on('message', (data, binary) => {
        ws.send(data, { binary })
      })
    })
  },
})

export default Echo
