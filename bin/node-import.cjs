/* What untangled attach needs inside a Node program before the recorder is loaded: the inspector's own evaluation can't
   use import(), but it can require this. */
const inspector = require("node:inspector");

/** Loads an ES module. */
module.exports = (url) => import(url);

/** Closes the inspector untangled attach had the program open. Node's own handler of SIGUSR1 goes with it, and the signal
    would end the program from then on: one that opens the inspector again takes its place. */
module.exports.close = () => {
  try { inspector.close(); } catch { /* closed */ }
  if (process.platform !== "win32" && !process.listenerCount("SIGUSR1")) process.on("SIGUSR1", () => { try { inspector.open(process.debugPort || 9229, "127.0.0.1"); } catch { /* open */ } });
};
