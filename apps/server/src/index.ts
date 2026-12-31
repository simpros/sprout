import { createProductionServer } from "./app.ts";
import { startGatewaySweep } from "./libs/sweep/start.ts";

const { app, config, db, previewDb, previewApp, dataVolumes } = await createProductionServer();
app.listen(config.port);
startGatewaySweep({ config, db, previewDb, app: previewApp, dataVolumes });
console.log(`sweep scheduled (${config.sweepCron}): first pass on the next boundary`);
