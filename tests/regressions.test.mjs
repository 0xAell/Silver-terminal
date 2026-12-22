import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function loadTypeScriptExports() {
  const bundle = await esbuild.build({
    stdin: {
      contents: `
        export { computePriceBounds, parseCandleCsv } from "./src/workbench/candleValidation";
        export { buildStrategyMarkers } from "./src/workbench/chartController";
        export { buildMovingAverageSeries } from "./src/workbench/movingAverage";
        export { STRATEGIES } from "./src/workbench/strategies";
        export { parseTerminalDataset } from "./src/terminal/terminalData";
      `,
      resolveDir: ROOT_DIR,
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
  });

  const encoded = Buffer.from(bundle.outputFiles[0].text, "utf8").toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

function lightweightChartsTimeToIndex(barTimestamps, targetTime) {
  if (barTimestamps.length === 0) {
    return null;
  }
  if (targetTime > barTimestamps[barTimestamps.length - 1]) {
    return barTimestamps.length - 1;
  }

  let left = 0;
  let right = barTimestamps.length;
  while (left < right) {
    const mid = (left + right) >> 1;
    if (barTimestamps[mid] < targetTime) {
      left = mid + 1;
    } else {
      right = mid;
    }
  }
  return left;
}

const apiPromise = loadTypeScriptExports();

test("buildStrategyMarkers aligns BUY and EXIT markers to the executing candle instead of shifting forward one bar", async () => {
  const { buildStrategyMarkers, parseCandleCsv, STRATEGIES } = await apiPromise;
  const csvPath = path.join(ROOT_DIR, "data", "reference", "xagusd_dukascopy_1w.csv");
  const candles = parseCandleCsv(fs.readFileSync(csvPath, "utf8"), { expectedInterval: "1w" });
  const barTimestamps = candles.map((row) => Math.floor(row.open_time / 1000));

  const emaCross = STRATEGIES.find((strategy) => strategy.id === "ema-cross");
  assert.ok(emaCross, "Expected ema-cross strategy to exist");

  const result = emaCross.run(candles);
  assert.ok(result && result.trades.length > 0, "Expected ema-cross trades on weekly silver reference");

  const markers = buildStrategyMarkers(result, candles);
  assert.equal(markers.length, result.trades.length * 2);

  for (let i = 1; i < markers.length; i += 1) {
    assert.ok(
      Number(markers[i - 1].time) <= Number(markers[i].time),
      "Markers must be sorted ascending by time",
    );
  }

  for (let tradeIdx = 0; tradeIdx < result.trades.length; tradeIdx += 1) {
    const trade = result.trades[tradeIdx];
    const buyMarker = markers[tradeIdx * 2];
    const exitMarker = markers[tradeIdx * 2 + 1];

    const expectedEntryIndex = candles.findIndex((row) => row.close_time_utc === trade.entryTime);
    const expectedExitIndex = candles.findIndex((row) => row.close_time_utc === trade.exitTime);
    assert.notEqual(expectedEntryIndex, -1);
    assert.notEqual(expectedExitIndex, -1);

    assert.equal(buyMarker.time, barTimestamps[expectedEntryIndex]);
    assert.equal(exitMarker.time, barTimestamps[expectedExitIndex]);
    assert.equal(lightweightChartsTimeToIndex(barTimestamps, Number(buyMarker.time)), expectedEntryIndex);
    assert.equal(lightweightChartsTimeToIndex(barTimestamps, Number(exitMarker.time)), expectedExitIndex);
  }
});

test("buildStrategyMarkers sorts out-of-order trades and skips invalid timestamps", async () => {
  const { buildStrategyMarkers } = await apiPromise;
  const candles = [
    {
      open_time: 1_700_000_000_000,
      close_time: 1_700_003_599_999,
      open_time_utc: "2023-11-14T22:13:20.000Z",
      close_time_utc: "2023-11-14T23:13:19.999Z",
      symbol: "SLV",
      interval: "1h",
      open: 23,
      high: 24,
      low: 22,
      close: 23.5,
      volume: 100,
      trade_count: 10,
    },
    {
      open_time: 1_700_003_600_000,
      close_time: 1_700_007_199_999,
      open_time_utc: "2023-11-14T23:13:20.000Z",
      close_time_utc: "2023-11-15T00:13:19.999Z",
      symbol: "SLV",
      interval: "1h",
      open: 23.5,
      high: 25,
      low: 23,
      close: 24.5,
      volume: 150,
      trade_count: 12,
    },
  ];

  const markers = buildStrategyMarkers(
    {
      strategyLabel: "Custom",
      tradeCount: 2,
      winRate: 50,
      totalReturnPct: 2,
      maxDrawdownPct: -1,
      trades: [
        {
          entryTime: candles[1].close_time_utc,
          exitTime: "not-a-date",
          entryPrice: 24.5,
          exitPrice: 24.0,
          returnPct: -2,
        },
        {
          entryTime: candles[0].close_time_utc,
          exitTime: candles[1].close_time_utc,
          entryPrice: 23.5,
          exitPrice: 24.5,
          returnPct: 4.25,
        },
      ],
    },
    candles,
  );

  assert.equal(markers.length, 3);
  assert.deepEqual(
    markers.map((marker) => marker.time),
    [1_700_000_000, 1_700_003_600, 1_700_003_600],
  );
});

test("moving average series and parseTerminalDataset floor sub-second open_time values to integer seconds", async () => {
  const { buildMovingAverageSeries, parseTerminalDataset } = await apiPromise;
  const baseOpenMs = Date.UTC(2026, 4, 4, 3, 39, 0, 500);
  const header =
    "open_time,close_time,open_time_utc,close_time_utc,symbol,interval,open,high,low,close,volume,trade_count";
  const lines = [header];

  for (let i = 0; i < 25; i += 1) {
    const openMs = baseOpenMs + i * 60_000;
    const closeMs = openMs + 59_000;
    const openUtc = new Date(openMs).toISOString();
    const closeUtc = new Date(closeMs).toISOString();
    const price = (30 + i * 0.1).toFixed(2);
    lines.push(`${openMs},${closeMs},${openUtc},${closeUtc},@265,1m,${price},${price},${price},${price},10,1`);
  }

  const dataset = parseTerminalDataset(lines.join("\n"), "1m");
  assert.equal(dataset.ema20.length, 6);

  const sma20 = buildMovingAverageSeries(dataset.rows, 20, "sma");
  assert.equal(sma20.length, 6);

  for (let i = 0; i < 6; i += 1) {
    const expectedTime = Math.floor(dataset.rows[19 + i].open_time / 1000);
    assert.equal(Number.isInteger(dataset.ema20[i].time), true);
    assert.equal(dataset.ema20[i].time, expectedTime);
    assert.equal(sma20[i].time, expectedTime);
  }
});

test("computePriceBounds handles 150,000+ candles without overflowing the call stack", async () => {
  const { computePriceBounds } = await apiPromise;
  const candles = Array.from({ length: 150_000 }, (_, index) => ({
    low: index === 42_123 ? 0.425 : 20 + (index % 50) * 0.1,
    high: index === 128_999 ? 198.75 : 25 + (index % 50) * 0.1,
  }));

  assert.deepEqual(computePriceBounds(candles), {
    low: 0.425,
    high: 198.75,
  });
  assert.throws(() => computePriceBounds([]), /Cannot compute price bounds/);
});
