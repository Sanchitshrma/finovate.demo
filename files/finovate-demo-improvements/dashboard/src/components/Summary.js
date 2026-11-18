import React, { useState, useEffect } from "react";
import api from "../utils/axios";
import { getBatchStockPrices } from "../services/stockService";

const Summary = () => {
  const [user, setUser] = useState(null);
  const [holdings, setHoldings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [portfolioData, setPortfolioData] = useState({
    totalInvestment: 0,
    currentValue: 0,
    totalPnL: 0,
    totalPnLPercent: 0,
    openingBalance: 50000, // replaced by the server value after the first fetch
    equity: 50000, // Starting balance
    marginsUsed: 0,
  });

  useEffect(() => {
    const refreshUser = () => {
      const userData = localStorage.getItem("user");
      if (!userData) {
        setUser(null);
        return;
      }

      try {
        setUser(JSON.parse(userData));
      } catch (error) {
        console.error("Failed to parse user data:", error);
      }
    };

    refreshUser();
    window.addEventListener("user-updated", refreshUser);
    window.addEventListener("focus", refreshUser);

    fetchPortfolioData();

    return () => {
      window.removeEventListener("user-updated", refreshUser);
      window.removeEventListener("focus", refreshUser);
    };
  }, []);

  const fetchPortfolioData = async () => {
    try {
      setLoading(true);

      // Fetch holdings
      const [holdingsRes, fundsRes] = await Promise.all([
        api.get("/allHoldings"),
        api.get("/funds"),
      ]);
      const cash = fundsRes.data.cash; // server-side cash ledger

      const holdingsData = holdingsRes.data;

      // Get real-time prices if there are holdings
      if (holdingsData.length > 0) {
        const symbols = holdingsData.map((h) => h.name);
        const fallbackPrices = {};
        holdingsData.forEach((h) => {
          fallbackPrices[h.name] = h.price;
        });

        const priceData = await getBatchStockPrices(symbols, fallbackPrices);

        // Update holdings with live prices
        const updatedHoldings = holdingsData.map((holding, index) => {
          const liveData = priceData[index];
          if (liveData) {
            return {
              ...holding,
              price: liveData.price,
            };
          }
          return holding;
        });

        setHoldings(updatedHoldings);

        // Calculate portfolio metrics
        const totalInvestment = updatedHoldings.reduce(
          (sum, h) => sum + h.avg * h.qty,
          0,
        );
        const currentValue = updatedHoldings.reduce(
          (sum, h) => sum + h.price * h.qty,
          0,
        );
        const totalPnL = currentValue - totalInvestment;
        const totalPnLPercent =
          totalInvestment > 0 ? (totalPnL / totalInvestment) * 100 : 0;

        setPortfolioData({
          totalInvestment,
          currentValue,
          totalPnL,
          totalPnLPercent,
          openingBalance: fundsRes.data.openingBalance,
          equity: cash, // Available balance
          marginsUsed: totalInvestment,
        });
      } else {
        setHoldings([]);
        setPortfolioData({
          totalInvestment: 0,
          currentValue: 0,
          totalPnL: 0,
          totalPnLPercent: 0,
          openingBalance: fundsRes.data.openingBalance,
          equity: cash,
          marginsUsed: 0,
        });
      }
    } catch (error) {
      console.error("Failed to fetch portfolio data:", error);
    } finally {
      setLoading(false);
    }
  };

  const formatCurrency = (value) => {
    if (value >= 100000) {
      return `${(value / 100000).toFixed(2)}L`;
    } else if (value >= 1000) {
      return `${(value / 1000).toFixed(2)}k`;
    }
    return value.toFixed(2);
  };

  const formatCompactCurrency = (value) =>
    new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      notation: "compact",
      maximumFractionDigits: 2,
    }).format(value || 0);

  const formatFullCurrency = (value) =>
    new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 2,
    }).format(value || 0);

  const getUserName = () => {
    if (!user) return "User";
    if (user.displayName && user.displayName.trim().length > 0) {
      return user.displayName.trim();
    }
    return user.email ? user.email.split("@")[0] : "User";
  };

  const investedRatio =
    portfolioData.totalInvestment > 0
      ? (portfolioData.totalInvestment / portfolioData.openingBalance) * 100
      : 0;

  const summaryCards = [
    {
      label: "Virtual funds available",
      value: formatFullCurrency(portfolioData.equity),
      meta: `${investedRatio.toFixed(1)}% of demo balance used`,
    },
    {
      label: "Paper portfolio value",
      value: formatFullCurrency(portfolioData.currentValue),
      meta: `${holdings.length} active holdings`,
    },
    {
      label: "Paper return",
      value: `${portfolioData.totalPnL >= 0 ? "+" : "-"}${formatFullCurrency(
        Math.abs(portfolioData.totalPnL),
      )}`,
      meta: `${portfolioData.totalPnLPercent >= 0 ? "+" : ""}${portfolioData.totalPnLPercent.toFixed(2)}% overall return`,
      tone: portfolioData.totalPnL >= 0 ? "profit" : "loss",
    },
  ];

  return (
    <div className="summary-shell">
      <section className="summary-hero">
        <div className="summary-hero-copy">
          <p className="summary-kicker">Portfolio overview</p>
          <h2>Welcome back, {getUserName()}</h2>
          <p className="summary-description">
            Review your paper portfolio using virtual funds and generated
            simulated prices.
          </p>
        </div>
        <div className="summary-badges">
          <span className="summary-badge">
            Starting demo balance {formatCompactCurrency(portfolioData.openingBalance)}
          </span>
          <span className={`summary-badge ${loading ? "is-muted" : ""}`}>
            {loading ? "Refreshing demo portfolio" : "Paper portfolio snapshot"}
          </span>
        </div>
      </section>

      <section className="summary-card-grid">
        {summaryCards.map((card) => (
          <article
            className={`summary-card ${card.tone || ""}`}
            key={card.label}
          >
            <p className="summary-card-label">{card.label}</p>
            <h3>{card.value}</h3>
            <p className="summary-card-meta">{card.meta}</p>
          </article>
        ))}
      </section>

      <section className="summary-detail-grid">
        <article className="summary-panel">
          <div className="summary-panel-head">
            <div>
              <p className="summary-panel-label">Virtual capital</p>
              <h3>Demo balance</h3>
            </div>
            <span className="summary-chip">
              {investedRatio.toFixed(1)}% of demo balance used
            </span>
          </div>

          <div className="summary-metrics">
            <div>
              <p>Virtual funds available</p>
              <strong>{formatFullCurrency(portfolioData.equity)}</strong>
            </div>
            <div>
              <p>Virtual funds used</p>
              <strong>{formatFullCurrency(portfolioData.marginsUsed)}</strong>
            </div>
            <div>
              <p>Starting demo balance</p>
              <strong>{formatFullCurrency(portfolioData.openingBalance)}</strong>
            </div>
          </div>
        </article>

        <article className="summary-panel">
          <div className="summary-panel-head">
            <div>
              <p className="summary-panel-label">Performance</p>
              <h3>Holdings ({holdings.length})</h3>
            </div>
            <span
              className={`summary-chip ${
                portfolioData.totalPnL >= 0 ? "profit" : "loss"
              }`}
            >
              {portfolioData.totalPnL >= 0 ? "Positive demo return" : "Negative demo return"}
            </span>
          </div>

          <div className="summary-metrics">
            <div>
              <p>Current value</p>
              <strong>{formatFullCurrency(portfolioData.currentValue)}</strong>
            </div>
            <div>
              <p>Paper order cost</p>
              <strong>
                {formatFullCurrency(portfolioData.totalInvestment)}
              </strong>
            </div>
            <div>
              <p>Total return</p>
              <strong
                className={portfolioData.totalPnL >= 0 ? "profit" : "loss"}
              >
                {portfolioData.totalPnL >= 0 ? "+" : "-"}
                {formatCurrency(Math.abs(portfolioData.totalPnL))} (
                {Math.abs(portfolioData.totalPnLPercent).toFixed(2)}%)
              </strong>
            </div>
          </div>
        </article>
      </section>
    </div>
  );
};

export default Summary;
