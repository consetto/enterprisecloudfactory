/**
 * abaplint on a thread of its own: it parses what anyone may have written, and a revision can be
 * large. The thread that serves requests stays free, and the caller can end this one.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { lintAbap } from '@ecf/abap-checks';

const { files, config } = workerData as { files: [string, string][]; config: string | null };
parentPort?.postMessage(lintAbap({ files: new Map(files), config }));
