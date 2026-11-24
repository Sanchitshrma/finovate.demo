import React from "react";
import "@testing-library/jest-dom";
import { render, screen, waitFor, act } from "@testing-library/react";
import WatchList from "./WatchList";
import GeneralContext from "./GeneralContext";
import api from "../utils/axios";
import priceStream from "../services/priceStream";
import { clearPriceCache } from "../services/stockService";

jest.mock("../utils/axios", () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn(), delete: jest.fn() } }));
jest.mock("./DoughnutChart", () => ({ DoughnutChart: () => null }));

const q = (symbol, price) => ({ symbol, price, change: +(price - 400).toFixed(2), changePercent: +(((price - 400) / 400) * 100).toFixed(2), prevClose: 400, ts: Date.now() });

const setup = ({ symbols = ["ITC", "TCS"], max = 50, limitsFail = false, quotes = [q("ITC", 411.11), q("TCS", 3010.5)] } = {}) => {
  api.get.mockImplementation(async (url) => {
    if (url === "/watchlist") return { data: symbols };
    if (url === "/limits") { if (limitsFail) throw new Error("nope"); return { data: { maxWatchlist: max } }; }
    if (url === "/quotes") return { data: { quotes } };
    return { data: [] };
  });
  return render(
    <GeneralContext.Provider value={{ openBuyWindow: jest.fn(), openSellWindow: jest.fn() }}>
      <WatchList />
    </GeneralContext.Provider>
  );
};

beforeEach(() => {
  api.get.mockReset();
  clearPriceCache();
  priceStream.close();
  priceStream.quotes.clear();
  priceStream.symbols = [];
  priceStream.WebSocketImpl = null;      // never open a real socket in tests; we feed messages by hand
});
afterEach(() => { priceStream.close(); });

describe("watchlist: live prices", () => {
  test("rows show server prices before the stream connects (REST fallback)", async () => {
    setup();
    expect(await screen.findByText("411.11")).toBeInTheDocument();
    expect(screen.getByText("3010.5")).toBeInTheDocument();
    expect(screen.getByText(/Not streaming/)).toBeInTheDocument();
  });

  test("a streamed tick updates the price on screen, and the status shows Live", async () => {
    setup();
    await screen.findByText("411.11");
    act(() => { priceStream._onMessage(JSON.stringify({ type: "ready" })); });
    expect(await screen.findByText(/Live · simulated/)).toBeInTheDocument();
    act(() => { priceStream._onMessage(JSON.stringify({ type: "tick", quotes: [q("ITC", 420.5)] })); });
    expect(await screen.findByText("420.5")).toBeInTheDocument();
    expect(screen.queryByText("411.11")).not.toBeInTheDocument();
    expect(screen.getByText("3010.5")).toBeInTheDocument();           // the other row is untouched
    act(() => { priceStream._onMessage(JSON.stringify({ type: "tick", quotes: [q("ITC", 399.25)] })); });
    expect(await screen.findByText("399.25")).toBeInTheDocument();     // keeps updating
  });

  test("a tick for a symbol that is not on the watchlist changes nothing", async () => {
    setup();
    await screen.findByText("411.11");
    act(() => { priceStream._onMessage(JSON.stringify({ type: "ready" })); });
    act(() => { priceStream._onMessage(JSON.stringify({ type: "tick", quotes: [q("SBIN", 999)] })); });
    expect(screen.queryByText("999.00")).not.toBeInTheDocument();
  });

  test("the status honestly reports a lost connection", async () => {
    setup();
    await screen.findByText("411.11");
    act(() => { priceStream._onMessage(JSON.stringify({ type: "ready" })); });
    await screen.findByText(/Live · simulated/);
    act(() => { priceStream.ws = null; priceStream.wantOpen = true; priceStream._onClose({ code: 1006 }); });
    expect(await screen.findByText(/Reconnecting/)).toBeInTheDocument();
    act(() => { priceStream.close(); });
  });
});

describe("watchlist: the real limit", () => {
  test("the label shows the server's limit, not a hard-coded 50", async () => {
    setup({ max: 75 });
    expect(await screen.findByText(/2 \/ 75 tracked/)).toBeInTheDocument();
  });
  test("falls back to 50 if the limit cannot be fetched", async () => {
    setup({ limitsFail: true });
    expect(await screen.findByText(/2 \/ 50 tracked/)).toBeInTheDocument();
  });
  test("Add Stock is disabled, with an explanation, when the watchlist is full", async () => {
    setup({ max: 2 });
    const button = await screen.findByRole("button", { name: /add stock to watchlist/i });
    await waitFor(() => expect(button).toBeDisabled());
    expect(button.getAttribute("title")).toMatch(/full \(2\)/);
  });
  test("Add Stock is enabled while there is room", async () => {
    setup({ max: 50 });
    const button = await screen.findByRole("button", { name: /add stock to watchlist/i });
    await waitFor(() => expect(screen.getByText(/2 \/ 50 tracked/)).toBeInTheDocument());
    expect(button).toBeEnabled();
  });
});

describe("watchlist: no request storms with the stream in place", () => {
  test("a burst of ticks causes no extra HTTP requests", async () => {
    setup();
    await screen.findByText("411.11");
    act(() => { priceStream._onMessage(JSON.stringify({ type: "ready" })); });
    const before = api.get.mock.calls.length;
    for (let i = 0; i < 50; i++) act(() => { priceStream._onMessage(JSON.stringify({ type: "tick", quotes: [q("ITC", 400 + i)] })); });
    await new Promise((r) => setTimeout(r, 300));
    expect(api.get.mock.calls.length).toBe(before);
  });
  test("initial load makes a bounded number of requests", async () => {
    setup();
    await screen.findByText("411.11");
    await new Promise((r) => setTimeout(r, 800));
    const urls = api.get.mock.calls.map(([u]) => u);
    expect(urls.filter((u) => u === "/watchlist").length).toBeLessThanOrEqual(2);
    expect(urls.filter((u) => u === "/limits").length).toBeLessThanOrEqual(2);
    expect(urls.filter((u) => u === "/quotes").length).toBeLessThanOrEqual(3);
  });
});
