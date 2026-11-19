import React from "react";
import { render, waitFor, act } from "@testing-library/react";
import WatchList from "./WatchList";
import GeneralContext from "./GeneralContext";
import api from "../utils/axios";

jest.mock("../utils/axios", () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn(), delete: jest.fn() } }));
// Charts need a canvas, which jsdom does not provide; they are irrelevant to request behaviour.
jest.mock("./DoughnutChart", () => ({ DoughnutChart: () => null }));
jest.mock("react-chartjs-2", () => ({ Doughnut: () => null, Line: () => null, Bar: () => null }), { virtual: true });

const renderWatchlist = () =>
  render(
    <GeneralContext.Provider value={{ openBuyWindow: jest.fn(), openSellWindow: jest.fn() }}>
      <WatchList />
    </GeneralContext.Provider>
  );

describe("WatchList request behaviour", () => {
  beforeEach(() => {
    api.get.mockReset();
    // A NEW array object on every call, exactly like a real JSON response. This is what used to trigger the loop.
    api.get.mockImplementation(async (url) => (url === "/watchlist" ? { data: ["ITC", "RELIANCE", "HUL"] } : { data: [] }));
  });

  test("loads the watchlist a bounded number of times, not in an endless loop", async () => {
    renderWatchlist();
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/watchlist"));
    // give any loop plenty of time to show itself (before the fix: hundreds of calls in this window)
    await act(async () => { await new Promise((r) => setTimeout(r, 1500)); });
    const calls = api.get.mock.calls.filter(([url]) => url === "/watchlist").length;
    expect(calls).toBeLessThanOrEqual(2);
  });

  test("an empty watchlist does not loop either", async () => {
    api.get.mockImplementation(async () => ({ data: [] }));
    renderWatchlist();
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    await act(async () => { await new Promise((r) => setTimeout(r, 1000)); });
    expect(api.get.mock.calls.length).toBeLessThanOrEqual(2);
  });
});
