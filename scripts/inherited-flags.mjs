// loads ahead of tsx, which makes stdout and stderr nonblocking, and stays JavaScript so tsx keeps its synchronous hooks
import { recordInheritedFlags } from '../src/cli/blocked-exit.ts';

await recordInheritedFlags();
