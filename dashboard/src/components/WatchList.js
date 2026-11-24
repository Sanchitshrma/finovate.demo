import React, { useState, useContext, useEffect, useCallback } from "react";

import GeneralContext from "./GeneralContext";

import { Tooltip, Grow } from "@mui/material";

import { watchlist as staticWatchlist } from "../data/data";
import { getBatchStockPrices } from "../services/stockService";
import api from "../utils/axios";
import { usePriceStream } from "../hooks/usePriceStream";
import AddStockModal from "./AddStockModal";

import {
  BarChartOutlined,
  KeyboardArrowDown,
  KeyboardArrowUp,
  MoreHoriz,
} from "@mui/icons-material";
import { DoughnutChart } from "./DoughnutChart";
import AnalyticsModal from "./AnalyticsModal";
import MoreActionsModal from "./MoreActionsModal";

const WatchList = () => {
  const [watchlist, setWatchlist] = useState([]);
  const [userWatchlistSymbols, setUserWatchlistSymbols] = useState([]);
  const [loading, setLoading] = useState(false);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [isAnalyticsOpen, setIsAnalyticsOpen] = useState(false);
  const [analyticsData, setAnalyticsData] = useState({ symbol: '', data: {} });
  const [isMoreOpen, setIsMoreOpen] = useState(false);
  const [moreSymbol, setMoreSymbol] = useState('');
  const [maxWatchlist, setMaxWatchlist] = useState(50); // replaced by the server's real limit
  const refreshInterval = parseInt(process.env.REACT_APP_PRICE_REFRESH_INTERVAL || '30') * 1000;

  // Live prices over WebSocket. The periodic refresh below stays as a safety net.
  const { quotes: liveQuotes, status: streamStatus } = usePriceStream(userWatchlistSymbols);

  // Fetch user's watchlist from backend
  const fetchUserWatchlist = useCallback(async () => {
    try {
      const response = await api.get("/watchlist");
      setUserWatchlistSymbols(response.data);
      return response.data;
    } catch (error) {
      console.error('Failed to fetch user watchlist:', error);
      return [];
    }
  }, []);

// Fetch real-time prices for user's watchlist
  // IMPORTANT: this callback must NOT depend on userWatchlistSymbols. fetchUserWatchlist() stores a fresh
  // array in that state on every call, so depending on it made updatePrices change identity each time,
  // which re-ran the load effect below, which fetched /watchlist again... an endless request loop
  // (about 27 requests per second) that exhausted the API rate limit. Callers pass the symbols explicitly.
  const updatePrices = useCallback(async (symbols) => {
    try {
      setLoading(true);
      
      if (symbols.length === 0) {
        setWatchlist([]);
        return;
      }

      // Filter static watchlist to only include user's stocks
      const userStocks = staticWatchlist.filter(stock => 
        symbols.includes(stock.name)
      );

      const fallbackPrices = {};
      userStocks.forEach(stock => {
        fallbackPrices[stock.name] = stock.price;
      });

      const priceData = await getBatchStockPrices(symbols, fallbackPrices);
      
      // Update watchlist with new prices
      const updatedWatchlist = symbols.map((symbol, index) => {
        const stockInfo = staticWatchlist.find(s => s.name === symbol) || {
          name: symbol,
          price: 0,
          percent: "0%",
          isDown: false,
        };
        
        const liveData = priceData[index];
        if (liveData) {
          return {
            ...stockInfo,
            price: liveData.price,
            percent: liveData.changePercent,
            isDown: liveData.change < 0,
            lastUpdated: liveData.timestamp,
            isSimulated: liveData.isSimulated || false,
          };
        }
        return stockInfo;
      });

      setWatchlist(updatedWatchlist);
    } catch (error) {
      console.error('Failed to update prices:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  // Initial load of user watchlist
  useEffect(() => {
    let active = true;
    const initializeWatchlist = async () => {
      const symbols = await fetchUserWatchlist();
      if (active && symbols.length > 0) {
        await updatePrices(symbols);
      }
    };
    initializeWatchlist();
    return () => {
      active = false;
    };
  }, [fetchUserWatchlist, updatePrices]);

  // The server's real watchlist limit (used for the "n / max" label and to disable Add when full).
  useEffect(() => {
    let active = true;
    api.get("/limits")
      .then((res) => { if (active && res.data && res.data.maxWatchlist > 0) setMaxWatchlist(res.data.maxWatchlist); })
      .catch(() => { /* keep the default label */ });
    return () => { active = false; };
  }, []);

  // Merge each live tick into the rows (only the rows whose quote changed are replaced).
  useEffect(() => {
    if (!Object.keys(liveQuotes).length) return;
    setWatchlist((rows) => {
      let changed = false;
      const next = rows.map((row) => {
        const q = liveQuotes[row.name];
        if (!q || (q.price === row.price && row.lastUpdated && row.lastUpdated === q.receivedAt)) return row;
        changed = true;
        return {
          ...row,
          price: q.price,
          percent: Number(q.changePercent).toFixed(2) + "%",
          isDown: q.change < 0,
          lastUpdated: q.receivedAt,
          isSimulated: true,
        };
      });
      return changed ? next : rows;
    });
  }, [liveQuotes]);

  // Periodic price updates
  useEffect(() => {
    if (userWatchlistSymbols.length === 0) return;
    
    const interval = setInterval(() => {
      updatePrices(userWatchlistSymbols);
    }, refreshInterval);
    
    return () => clearInterval(interval);
  }, [userWatchlistSymbols, refreshInterval, updatePrices]);

  // Handle adding stock
  const handleStockAdded = async (symbol) => {
    const updatedSymbols = await fetchUserWatchlist();
    await updatePrices(updatedSymbols);
  };

  // Handle removing stock
  const handleRemoveStock = async (symbol) => {
    try {
      await api.delete(`/watchlist/${symbol}`);
      const updatedSymbols = await fetchUserWatchlist();
      await updatePrices(updatedSymbols);
    } catch (error) {
      console.error('Failed to remove stock:', error);
      alert('Failed to remove stock from watchlist');
    }
  };

  const labels = watchlist.map((stock) => stock.name);
  const data = {
    labels,
    datasets: [
      {
        label: "Price",
        data: watchlist.map((stock) => stock.price),
        backgroundColor: [
          "rgba(255, 99, 132, 0.5)",
          "rgba(54, 162, 235, 0.5)",
          "rgba(255, 206, 86, 0.5)",
          "rgba(75, 192, 192, 0.5)",
          "rgba(153, 102, 255, 0.5)",
          "rgba(255, 159, 64, 0.5)",
        ],
        borderColor: [
          "rgba(255, 99, 132, 1)",
          "rgba(54, 162, 235, 1)",
          "rgba(255, 206, 86, 1)",
          "rgba(75, 192, 192, 1)",
          "rgba(153, 102, 255, 1)",
          "rgba(255, 159, 64, 1)",
        ],
        borderWidth: 1,
      },
    ],
  };

  return (
    <div className="watchlist-container">
      <div className="search-container">
        <div className="watchlist-header-copy">
          <div className="watchlist-header-main">
            <div className="watchlist-header-text">
              <p className="watchlist-kicker">Market radar</p>
              <h3>Watchlist</h3>
            </div>
          </div>
          <div className="watchlist-header-meta">
            <span className="counts">
              {watchlist.length} / {maxWatchlist} tracked
              {loading && <span style={{ marginLeft: "10px", fontSize: "12px" }}>Refreshing</span>}
            </span>
            <span
              className="live-status"
              role="status"
              data-status={streamStatus}
              title={
                streamStatus === "live"
                  ? "Prices are streaming from the server (simulated feed)"
                  : streamStatus === "unauthorized"
                    ? "Session ended: sign in again to resume live prices"
                    : "Live stream unavailable: prices refresh periodically instead"
              }
              style={{
                marginLeft: 10,
                fontSize: 12,
                color: streamStatus === "live" ? "#15803d" : streamStatus === "idle" ? "#6b7280" : "#b45309",
              }}
            >
              <span aria-hidden="true">●</span>{" "}
              {streamStatus === "live"
                ? "Live · simulated"
                : streamStatus === "connecting" || streamStatus === "reconnecting"
                  ? "Reconnecting…"
                  : streamStatus === "unauthorized"
                    ? "Signed out"
                    : "Not streaming"}
            </span>
            <button 
              className="add-stock-button"
              onClick={() => setIsAddModalOpen(true)}
              disabled={userWatchlistSymbols.length >= maxWatchlist}
              title={userWatchlistSymbols.length >= maxWatchlist ? `Watchlist is full (${maxWatchlist}). Remove a stock to add another.` : "Add stock to watchlist"}
              aria-label="Add stock to watchlist"
            >
              + Add Stock
            </button>
          </div>
        </div>
      </div>

      {watchlist.length === 0 ? (
        <div className="empty-watchlist">
          <p>Your watchlist is empty</p>
          <button 
            className="add-first-stock"
            onClick={() => setIsAddModalOpen(true)}
          >
            + Add your first stock
          </button>
        </div>
      ) : (
        <>
          <ul className="list">
            {watchlist.map((stock, index) => {
              return (
                <WatchListItem 
                  stock={stock} 
                  key={index} 
                  onRemove={handleRemoveStock}
                  onAnalytics={() => {
                    setAnalyticsData({ symbol: stock.name, data: stock });
                    setIsAnalyticsOpen(true);
                  }}
                  onMore={() => { setMoreSymbol(stock.name); setIsMoreOpen(true); }}
                />
              );
            })}
          </ul>
          <DoughnutChart data={data} />
        </>
      )}
      
      <AddStockModal 
        isOpen={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        onStockAdded={handleStockAdded}
        trackedSymbols={userWatchlistSymbols}
        isFull={userWatchlistSymbols.length >= maxWatchlist}
        maxWatchlist={maxWatchlist}
      />

      <AnalyticsModal
        isOpen={isAnalyticsOpen}
        onClose={() => setIsAnalyticsOpen(false)}
        symbol={analyticsData.symbol}
        data={analyticsData.data}
      />

      <MoreActionsModal
        isOpen={isMoreOpen}
        onClose={() => setIsMoreOpen(false)}
        symbol={moreSymbol}
        onRemove={handleRemoveStock}
      />
    </div>
  );
};

export default WatchList;

const WatchListItem = ({ stock, onRemove, onAnalytics, onMore }) => {
  const [showWatchlistActions, setShowWatchlistActions] = useState(false);

  const handelMouseEnter = (e) => {
    setShowWatchlistActions(true);
  };

  const handelMouseLeave = (e) => {
    setShowWatchlistActions(false);
  };

  const handleDelete = (e) => {
    e.stopPropagation();
    if (window.confirm(`Remove ${stock.name} from watchlist?`)) {
      onRemove(stock.name);
    }
  };

  return (
    <li onMouseEnter={handelMouseEnter} onMouseLeave={handelMouseLeave}>
      <div className="item">
        <p className={stock.isDown ? "dowm" : "up"}>{stock.name}</p>
        <div className="itemInfo">
          <span className="percent">{stock.percent}</span>
          {stock.isDown ? (
            <KeyboardArrowDown className="down" />
          ) : (
            <KeyboardArrowUp className="down" />
          )}
          <span className="price">{stock.price}</span>
        </div>
      </div>
      {showWatchlistActions && (
        <>
          <button 
            className="delete-button"
            onClick={handleDelete}
            title="Remove from watchlist"
          >
            ×
          </button>
          <WatchListActions uid={stock.name} onAnalytics={onAnalytics} onMore={onMore} />
        </>
      )}
    </li>
  );
};

const WatchListActions = ({ uid, onAnalytics, onMore }) => {
  const generalContext = useContext(GeneralContext);

  const handleSellClick = () => {
    generalContext.openSellWindow(uid);
  };

  const handleBuyClick = () => {
    generalContext.openBuyWindow(uid);
  };

  return (
    <span className="actions">
      <span>
        <Tooltip
          title="Buy (B)"
          placement="top"
          arrow
          TransitionComponent={Grow}
          onClick={handleBuyClick}
        >
          <button className="buy">Buy</button>
        </Tooltip>
        <Tooltip
          title="Sell (S)"
          placement="top"
          arrow
          TransitionComponent={Grow}
          onClick={handleSellClick}
        >
          <button className="sell">Sell</button>
        </Tooltip>
        <Tooltip
          title="Analytics (A)"
          placement="top"
          arrow
          TransitionComponent={Grow}
        >
          <button className="action" onClick={onAnalytics} aria-label={`Open analytics for ${uid}`}>
            <BarChartOutlined className="icon" />
          </button>
        </Tooltip>
        <Tooltip title="More" placement="top" arrow TransitionComponent={Grow}>
          <button className="action" onClick={onMore} aria-label={`More actions for ${uid}`}>
            <MoreHoriz className="icon" />
          </button>
        </Tooltip>
      </span>
    </span>
  );
};
