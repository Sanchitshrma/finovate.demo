import { useEffect, useRef, useState } from "react";
import priceStream from "../services/priceStream";

/**
 * Subscribes the shared price stream to `symbols` and returns the latest quotes ({ SYMBOL: quote })
 * plus the connection status. Re-renders at most once per received message batch.
 */
export function usePriceStream(symbols, stream = priceStream) {
  const [quotes, setQuotes] = useState(() => stream.getAllQuotes());
  const [status, setStatus] = useState(stream.status);
  const key = [...new Set(symbols || [])].sort().join(",");
  const latest = useRef(symbols);
  latest.current = symbols;

  useEffect(() => {
    stream.setSymbols(latest.current || []);
  }, [key, stream]);

  useEffect(() => {
    const offQuotes = stream.onQuotes((batch) =>
      setQuotes((prev) => {
        const next = { ...prev };
        for (const q of batch) next[q.symbol] = q;
        return next;
      })
    );
    const offStatus = stream.onStatus(setStatus);
    setStatus(stream.status);
    return () => { offQuotes(); offStatus(); };
  }, [stream]);

  return { quotes, status };
}
