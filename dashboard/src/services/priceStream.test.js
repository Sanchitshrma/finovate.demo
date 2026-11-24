import { PriceStream, wsUrlFor } from "./priceStream";

// A fake WebSocket the tests can drive by hand.
class FakeWS {
  static instances = [];
  constructor(url) { this.url = url; this.sent = []; this.closedWith = null; FakeWS.instances.push(this); }
  send(data) { this.sent.push(JSON.parse(data)); }
  close(code) { this.closedWith = code; }
  // test helpers
  open() { this.onopen && this.onopen(); }
  message(obj) { this.onmessage && this.onmessage({ data: JSON.stringify(obj) }); }
  drop(code = 1006) { this.onclose && this.onclose({ code }); }
}
const last = () => FakeWS.instances[FakeWS.instances.length - 1];

let clock, stream;
const make = (opts = {}) => new PriceStream({ url: "ws://x/ws", getToken: () => "tok", WebSocketImpl: FakeWS, now: () => clock, random: () => 1, ...opts });
const goLive = (s) => { s.setSymbols(["ITC", "TCS"]); last().open(); last().message({ type: "ready" }); };

beforeEach(() => { jest.useFakeTimers(); FakeWS.instances = []; clock = 1_000_000; stream = make(); });
afterEach(() => { stream.close(); jest.useRealTimers(); });

describe("url", () => {
  test("http -> ws and https -> wss, with the /ws path", () => {
    expect(wsUrlFor("http://localhost:8000")).toBe("ws://localhost:8000/ws");
    expect(wsUrlFor("https://api.example.com/")).toBe("wss://api.example.com/ws");
  });
});

describe("connection lifecycle", () => {
  test("does nothing until it has symbols, and nothing without a token", () => {
    expect(FakeWS.instances).toHaveLength(0);
    const noToken = make({ getToken: () => null });
    noToken.setSymbols(["ITC"]);
    expect(FakeWS.instances).toHaveLength(0);
    expect(noToken.status).toBe("idle");
  });
  test("authenticates in the FIRST message (token never in the URL), then subscribes once ready", () => {
    stream.setSymbols(["tcs", "itc", "ITC"]);
    expect(stream.status).toBe("connecting");
    expect(last().url).toBe("ws://x/ws");
    expect(last().url).not.toContain("tok");
    last().open();
    expect(last().sent).toEqual([{ type: "auth", token: "tok" }]);
    last().message({ type: "ready" });
    expect(stream.status).toBe("live");
    expect(last().sent[1]).toEqual({ type: "subscribe", symbols: ["ITC", "TCS"] });   // normalised, de-duplicated, sorted
  });
  test("changing symbols re-subscribes on the same connection (no reconnect)", () => {
    goLive(stream);
    const ws = last();
    stream.setSymbols(["ITC", "TCS", "SBIN"]);
    expect(FakeWS.instances).toHaveLength(1);
    expect(ws.sent[ws.sent.length - 1]).toEqual({ type: "subscribe", symbols: ["ITC", "SBIN", "TCS"] });
  });
  test("setting the same symbols again is a no-op", () => {
    goLive(stream);
    const n = last().sent.length;
    stream.setSymbols(["TCS", "ITC"]);
    expect(last().sent).toHaveLength(n);
  });
  test("an empty symbol list closes the connection", () => {
    goLive(stream);
    const ws = last();
    stream.setSymbols([]);
    expect(ws.closedWith).toBe(1000);
    expect(stream.status).toBe("idle");
  });
});

describe("quotes", () => {
  test("snapshots and ticks are stored with a receive time and pushed to listeners", () => {
    const seen = [];
    stream.onQuotes((b) => seen.push(b));
    goLive(stream);
    last().message({ type: "snapshot", quotes: [{ symbol: "ITC", price: 400, change: 0, changePercent: 0 }] });
    clock += 1000;
    last().message({ type: "tick", quotes: [{ symbol: "ITC", price: 401.5, change: 1.5, changePercent: 0.38 }] });
    expect(seen).toHaveLength(2);
    expect(stream.getQuote("itc")).toMatchObject({ price: 401.5, receivedAt: clock });
    expect(stream.getAllQuotes().ITC.price).toBe(401.5);
  });
  test("listeners can unsubscribe, and one throwing listener does not stop the others", () => {
    const ok = jest.fn();
    stream.onQuotes(() => { throw new Error("boom"); });
    const off = stream.onQuotes(ok);
    goLive(stream);
    last().message({ type: "tick", quotes: [{ symbol: "ITC", price: 1 }] });
    expect(ok).toHaveBeenCalledTimes(1);
    off();
    last().message({ type: "tick", quotes: [{ symbol: "ITC", price: 2 }] });
    expect(ok).toHaveBeenCalledTimes(1);
  });
  test("isFresh only trusts recent quotes while the stream is live", () => {
    goLive(stream);
    last().message({ type: "tick", quotes: [{ symbol: "ITC", price: 400 }] });
    expect(stream.isFresh("ITC", 5000)).toBe(true);
    clock += 6000;
    expect(stream.isFresh("ITC", 5000)).toBe(false);         // stale
    expect(stream.isFresh("NOPE")).toBe(false);              // unknown
    clock -= 6000;
    last().drop();                                           // connection lost: quotes no longer "fresh"
    expect(stream.isFresh("ITC", 5000)).toBe(false);
  });
  test("garbage messages are ignored", () => {
    goLive(stream);
    last().onmessage({ data: "{not json" });
    last().message({ type: "tick", quotes: "nope" });
    last().message({ type: "mystery" });
    expect(stream.status).toBe("live");
  });
});

describe("reconnecting", () => {
  test("after a drop it reconnects with exponential backoff and re-subscribes", () => {
    goLive(stream);
    last().drop();
    expect(stream.status).toBe("reconnecting");
    jest.advanceTimersByTime(999);
    expect(FakeWS.instances).toHaveLength(1);              // first retry waits ~1 s
    jest.advanceTimersByTime(2);
    expect(FakeWS.instances).toHaveLength(2);
    last().drop();                                         // second failure: ~2 s
    jest.advanceTimersByTime(1500);
    expect(FakeWS.instances).toHaveLength(2);
    jest.advanceTimersByTime(600);
    expect(FakeWS.instances).toHaveLength(3);
    last().open(); last().message({ type: "ready" });      // success resets the backoff and restores the subscription
    expect(stream.status).toBe("live");
    expect(last().sent[last().sent.length - 1]).toEqual({ type: "subscribe", symbols: ["ITC", "TCS"] });
    last().drop();
    jest.advanceTimersByTime(1001);
    expect(FakeWS.instances).toHaveLength(4);              // back to ~1 s, not 4 s
  });
  test("the backoff is capped at 30 seconds", () => {
    goLive(stream);
    for (let i = 0; i < 12; i++) { last().drop(); jest.advanceTimersByTime(31000); }
    const before = FakeWS.instances.length;
    last().drop();
    jest.advanceTimersByTime(29000);
    expect(FakeWS.instances.length).toBe(before);
    jest.advanceTimersByTime(2000);
    expect(FakeWS.instances.length).toBe(before + 1);
  });
  test("4001 / 4002 (unauthorised / session expired) are NOT retried", () => {
    goLive(stream);
    last().drop(4002);
    expect(stream.status).toBe("unauthorized");
    jest.advanceTimersByTime(120000);
    expect(FakeWS.instances).toHaveLength(1);
  });
  test("closing on purpose never reconnects", () => {
    goLive(stream);
    stream.close();
    jest.advanceTimersByTime(60000);
    expect(FakeWS.instances).toHaveLength(1);
    expect(stream.status).toBe("idle");
  });
  test("a dead connection (nothing heard for 45 s) is closed so it can reconnect", () => {
    goLive(stream);
    const ws = last();
    clock += 46000;
    jest.advanceTimersByTime(20000);                        // the ping timer fires
    expect(ws.closedWith).not.toBeNull();
  });
  test("it pings regularly while healthy", () => {
    goLive(stream);
    jest.advanceTimersByTime(20000);
    expect(last().sent.some((m) => m.type === "ping")).toBe(true);
  });
  test("without WebSocket support it stays idle and never throws", () => {
    const s = make({ WebSocketImpl: null });
    expect(() => s.setSymbols(["ITC"])).not.toThrow();
    expect(s.status).toBe("idle");
  });
  test("status changes are announced to listeners", () => {
    const seen = [];
    stream.onStatus((s) => seen.push(s));
    goLive(stream);
    last().drop();
    expect(seen).toEqual(["connecting", "live", "reconnecting"]);
  });
});
