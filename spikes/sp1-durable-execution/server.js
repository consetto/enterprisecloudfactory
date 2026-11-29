const cds = require('@sap/cds')
// Every instance asks for the same named task at start-up; the platform is expected to keep it single.
cds.once('served', async () => {
  const srv = await cds.connect.to('EngineService')
  await srv.schedule('tick', {}).every('3s').as('reader')
  console.log(`[sp1] instance ${process.env.INSTANCE} up, scheduled task 'reader' requested`)
})
module.exports = cds.server
