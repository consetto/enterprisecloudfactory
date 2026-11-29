const cds = require('@sap/cds')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const INSTANCE = process.env.INSTANCE || '?'

module.exports = class EngineService extends cds.ApplicationService {
  init() {
    const { Effects, Attempts, Ticks } = cds.entities('sp1')

    // Enqueue the first step of each run in the caller's transaction.
    this.on('start', async req => {
      const { prefix, runs, steps, slowMs } = req.data
      const queued = cds.queued(this)
      for (let i = 1; i <= runs; i++) await queued.send('step', { run: `${prefix}-${i}`, step: 1, total: steps, slowMs })
      return `enqueued ${runs} runs`
    })

    // One step: record the attempt, do slow "work", then write the effect and enqueue the next step together.
    this.on('step', async msg => {
      const { run, step, total, slowMs } = msg.data
      await cds.tx(tx => tx.run(INSERT.into(Attempts).entries({ run, step, instance: INSTANCE, at: new Date().toISOString() })))
      await sleep(slowMs)
      const done = await SELECT.one.from(Effects).where({ run, step })
      if (!done) await INSERT.into(Effects).entries({ run, step, instance: INSTANCE, at: new Date().toISOString() })
      if (step < total) await cds.queued(this).send('step', { run, step: step + 1, total, slowMs })
    })

    this.on('tick', async () => {
      await INSERT.into(Ticks).entries({ instance: INSTANCE, at: new Date().toISOString() })
    })
    return super.init()
  }
}
