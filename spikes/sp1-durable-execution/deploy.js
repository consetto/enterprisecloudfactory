const cds = require('@sap/cds')
;(async () => {
  const csn = await cds.load(['db', 'srv', '@sap/cds/srv/outbox'])
  await cds.deploy(csn).to('db')
  console.log('deployed')
  process.exit(0)
})().catch(e => { console.error(e); process.exit(1) })
