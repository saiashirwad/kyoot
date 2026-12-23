import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Clock, effect, Fail, Kyoot, op, Random, type OpsOf, type Step } from "kyoot";
import * as Sim from "kyoot/sim";

type HttpError = { readonly _tag: "HttpError"; readonly status: number };

export const Http = effect("http", { get: op<string, string, HttpError>() });

type Real = OpsOf<typeof Http> | OpsOf<typeof Clock> | OpsOf<typeof Random>;
type Asking<A> = Exclude<Step<A, Real>, { readonly done: true }>;

const perform = async <A>(step: Asking<A>, signal?: AbortSignal): Promise<() => Step<A, Real>> => {
  switch (step.key) {
    case "clock/now":
      return () => step.resume(Date.now());
    case "random/next":
      return () => step.resume(Math.random());
    case "clock/sleep":
      await delay(step.payload, undefined, { signal });
      return () => step.resume();
    case "http/get": {
      const response = await fetch(step.payload, { signal });
      const text = await response.text();
      return () =>
        response.ok ? step.resume(text) : step.fail({ _tag: "HttpError", status: response.status });
    }
  }
};

export async function runAsync<A>(program: Kyoot<A, Real>, signal?: AbortSignal): Promise<A> {
  let step: Step<A | undefined, Real> = Kyoot.step(program);
  let cancelled = false;
  while (!step.done) {
    const asking: Asking<A | undefined> = step;
    if (signal?.aborted && !cancelled) {
      cancelled = true;
      step = asking.cancel();
      continue;
    }
    // Nothing cuts the cleanup short: once the program is cancelled, the signal has done its work.
    const until = cancelled ? undefined : signal;
    // Going on is outside of the `catch`: what the program itself throws is not for it to handle.
    const goOn = await perform(asking, until).catch((error) => () => {
      return until?.aborted ? asking : asking.raise(error);
    });
    step = goOn();
  }
  if (cancelled) throw signal!.reason;
  return step.value as A;
}

export const patient = (url: string, log: string[]) =>
  Http.get(url).pipe(
    Fail.retry({ times: 5, delay: (attempt) => 20 * 2 ** attempt }),
    Fail.catchTag("HttpError", ({ status }) => `gave up at ${status}`),
    Kyoot.ensuring(() => log.push("closed")),
  );

export const flaky = (times: number) => {
  let asked = 0;
  return () => (asked++ < times ? 503 : 200);
};

export async function withServer<A>(status: () => number, use: (url: string) => Promise<A>) {
  const server = createServer((_, response) => {
    response.statusCode = status();
    response.end("hello");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

export const simulated = (status: () => number, log: string[]) =>
  Sim.run(
    patient("http://example.com", log).pipe(
      Http.get.handle(() => {
        const code = status();
        return code === 200 ? "hello" : Fail.fail<HttpError>({ _tag: "HttpError", status: code });
      }),
    ),
    { seed: 0 },
  );

if (import.meta.main) {
  const log: string[] = [];
  const { exit, now } = simulated(flaky(3), log);
  console.log(`simulated: ${Sim.showExit(exit)}, ${now}ms on its own clock`);

  await withServer(flaky(3), async (url) => {
    const started = performance.now();
    const text = await runAsync(patient(url, log));
    console.log(`for real:  ok "${text}", ${Math.round(performance.now() - started)}ms on yours`);
  });
  await withServer(flaky(Infinity), async (url) => {
    const why = await runAsync(patient(url, log), AbortSignal.timeout(50)).catch((e) => e.name);
    console.log(`cancelled: ${why}, and it still ${log.at(-1)}`);
  });
}
