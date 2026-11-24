import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import api from "../utils/axios";
import { watchlist as availableStocks } from "../data/data";
import "./AddStockModal.css";

const PAGE_SIZE = 24;

const AddStockModal = ({ isOpen, onClose, onStockAdded, trackedSymbols = [], isFull = false, maxWatchlist = 50 }) => {
  const [searchTerm, setSearchTerm] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  useEffect(() => { setVisibleCount(PAGE_SIZE); }, [searchTerm, isOpen]); // a new search starts from the top

  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const filteredStocks = availableStocks.filter((stock) =>
    stock.name.toLowerCase().includes(searchTerm.toLowerCase())
  );
  const visibleStocks = filteredStocks.slice(0, visibleCount);
  const tracked = new Set(trackedSymbols);

  const handleAddStock = async (symbol) => {
    try {
      setLoading(true);
      setError("");
      
      await api.post("/watchlist", { symbol });
      
      setSearchTerm("");
      onStockAdded(symbol);
      onClose();
    } catch (err) {
      console.error("Failed to add stock:", err);
      if (err.response && err.response.data && err.response.data.message) {
        setError(err.response.data.message);
      } else {
        setError("Failed to add stock to watchlist");
      }
    } finally {
      setLoading(false);
    }
  };

  return createPortal(
    <div className="add-stock-overlay" onClick={onClose}>
      <div className="add-stock-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <p className="modal-kicker">Watchlist manager</p>
            <h2>Add Stock to Watchlist</h2>
            <p className="modal-subtitle">
              Search the instrument universe and pin stocks to your market radar.
            </p>
          </div>
          <button className="close-button" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="modal-body">
          <div className="search-box">
            <input
              type="text"
              placeholder="Search stocks (e.g., INFY, TCS, RELIANCE)"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              autoFocus
            />
          </div>

          <div className="modal-results-bar">
            <span>{filteredStocks.length} results found</span>
            <span>Showing {visibleStocks.length} of {filteredStocks.length}</span>
          </div>

          {isFull && (
            <div className="error-message">
              Your watchlist is full ({maxWatchlist} stocks). Remove one to add another.
            </div>
          )}
          {error && <div className="error-message">{error}</div>}

          <div className="stocks-list">
            {filteredStocks.length === 0 ? (
              <div className="no-results">
                <p>No stocks found</p>
              </div>
            ) : (
              visibleStocks.map((stock) => (
                <div key={stock.name} className="stock-item">
                  <div className="stock-info">
                    <span className="stock-name">{stock.name}</span>
                    <span className="stock-price">₹{stock.price.toFixed(2)}</span>
                  </div>
                  <button
                    className="add-button"
                    onClick={() => handleAddStock(stock.name)}
                    disabled={loading || isFull || tracked.has(stock.name)}
                  >
                    {tracked.has(stock.name) ? "Added" : loading ? "Adding..." : "+ Add"}
                  </button>
                </div>
              ))
            )}
            {filteredStocks.length > visibleStocks.length && (
              <button
                type="button"
                className="add-button"
                style={{ width: "100%", marginTop: 8 }}
                onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}
              >
                Show more ({filteredStocks.length - visibleStocks.length} remaining)
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};

export default AddStockModal;
