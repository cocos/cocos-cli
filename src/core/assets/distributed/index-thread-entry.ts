import { parentPort, workerData } from 'node:worker_threads';
import { buildLazyUuidSourceIndex } from './lazy-uuid-index';
import { flushStartup } from './startup-trace';

// Never publish from the thread. A late result cannot overwrite a fallback index.
if (parentPort) {
    const port = parentPort;
    buildLazyUuidSourceIndex(workerData, true).then(data => {
        flushStartup();
        port.postMessage(data);
    }).catch(error => {
        flushStartup();
        port.postMessage({ error: String(error) });
    });
}
