# F28P65x RAM acceptance fixture

Build from a source checkout using the installed TI C28x compiler. The commands below create both images in the checkout's ignored artifact directory. Set `CGT` to your installed compiler directory.

```sh
CGT=/Applications/ti/ccs2100/ccs/tools/compiler/ti-cgt-c2000_25.11.1.LTS
repo=$(pwd)
fixture="$repo/examples/breakpoint-dlog"
build="$repo/artifacts/breakpoint-dlog"
mkdir -p "$build"
cd "$build"
"$CGT/bin/cl2000" -v28 -ml --abi=eabi -g --opt_level=off "$fixture/fixture.c" -z --rom_model --stack_size=0x80 -o cpu1.out -m cpu1.map "$fixture/local-ram.cmd" "$CGT/lib/rts2800_ml_eabi.lib"
"$CGT/bin/cl2000" -v28 -ml --abi=eabi -g --opt_level=off --define=FIXTURE_CPU2 "$fixture/fixture.c" -z --rom_model --stack_size=0x80 -o cpu2.out -m cpu2.map "$fixture/local-ram.cmd" "$CGT/lib/rts2800_ml_eabi.lib"
cd "$repo"
```

For an authorized hardware run, select the registered bench and set the explicit image paths. Keep the sibling maps with these images. The existing MCP hardware runner loads both cores' local RAM, runs CPU1 and closes the session on success or failure.

```sh
export C2000_BOARD_ID="your-registered-board-id"
C2000_HARDWARE_TEST=1 C2000_RUN_BREAKPOINT_DLOG=1 \
  C2000_CPU1_OUT="$build/cpu1.out" C2000_CPU2_OUT="$build/cpu2.out" \
  npm run acceptance:ccs:mcp
```

The hook checks CPU1 at `fixtureStop`, `fixtureReady == 0x5A3C`, and CPU2 still halted at its original PC with its original image. Chronological samples come from physical ring slots `[2,3,0,1]`. Channel A is `[2,3,4,5]` and B is `[102,103,104,105]`. The sample rate of 1 Hz is a placeholder for ordering only. This fixture does not measure hardware timing.
