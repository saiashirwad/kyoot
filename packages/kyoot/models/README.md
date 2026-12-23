# Models

[TLA-ts](https://tla-ts.com) runs the real source through every schedule, or every input, of these small programs.

```sh
pnpm -F kyoot verify   # a few minutes
```

| Model     | What has to hold                                                             |
| --------- | ---------------------------------------------------------------------------- |
| `fibers`  | A stopped fiber runs nothing more, interrupts are prompt, nothing gets stuck |
| `mix`     | Two fibers in a `control` always end, and clean up once                      |
| `tickets` | `buyTicketSafely` sells the last ticket once                                 |
| `journal` | A restart ends up where the program was                                      |
| `all`     | `Fiber.all` gives every value in order, whatever the concurrency             |
| `time`    | `showTime` never shows 60 seconds                                            |

A pass is about these programs and inputs, not about all programs. `journal` leaves out real `Error`
objects, as TLA-ts can't model their stacks. `mix` has only some of the things its fibers could do.

`fibers` and `tickets` have one exported rule each, and everything runs with one worker: TLA-ts 0.0.24
fails with an internal error otherwise.
