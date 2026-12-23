import { loadConfig } from "./config.ts";
import { createApp } from "./server.ts";

const config = loadConfig();
void config.demo?.desk.start();
createApp(config).listen(config.port, config.host, () => {
  console.log(`Listening on ${config.host}:${config.port}; Twilio should call ${config.publicBaseUrl}/voice`);
});
