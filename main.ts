// StrataScalp entrypoint for make.fun agent-fun/bars-replay/v1 (Node 22 erasable TypeScript).

import { runBars } from './vendor/makefun-bars.ts';
import { StrataScalpStrategy } from './src/strategy.ts';

await runBars(new StrataScalpStrategy());
