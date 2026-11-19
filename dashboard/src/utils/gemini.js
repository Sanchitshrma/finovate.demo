// Client for the backend AI proxy. The Gemini key lives ONLY on the server.
import api from "./axios";

export async function generateStockInsights({ symbol, history, extraContext, dataSource }) {
  try {
    const all = history || [];
    const step = Math.max(1, Math.ceil(all.length / 300));
    const sampled = all.filter((_, i) => i % step === 0 || i === all.length - 1);

    const payload = {
      symbol,
      history: sampled.map((p) => ({ date: p.date.toISOString(), close: p.close })),
      extraContext,
      dataSource, // "market" for real closes, "simulated" otherwise
    };

    const { data } = await api.post("/ai/insights", payload);
    return data; // { text, html }
  } catch (proxyErr) {
    // Surface the backend's message directly in the UI.
    const backendMessage =
      proxyErr?.response?.data?.message ||
      proxyErr?.response?.data?.error ||
      proxyErr?.message;

    throw new Error(backendMessage || "AI insights backend error");
  }
}
