import React from "react";
import Hero from "./Hero";
import LeftSection from "./LeftSection";
import RightSection from "./RightSection";
import TechStack from "./TechStack";
import OpenAccount from "../OpenAccount";

const DASHBOARD_URL =
  process.env.REACT_APP_DASHBOARD_URL ||
  (process.env.NODE_ENV === "production" ? "https://finovate-dashboard.vercel.app" : "http://localhost:3000");

function ProductPage() {
  return (
    <>
      <Hero />
      <LeftSection
        icon="fa-solid fa-chart-line"
        productName="Watchlist and portfolio"
        productDescription="Follow symbols in a watchlist, then review simulated holdings, positions and order history. Everything is scoped to your own demo account."
        tryDemo={DASHBOARD_URL}
        tryDemoLabel="Open the dashboard"
      />
      <RightSection
        icon="fa-solid fa-right-left"
        productName="Paper orders"
        productDescription="Place simulated BUY and SELL orders against a virtual balance. Holdings update with a weighted-average cost, and nothing is sent to a broker or exchange."
      />
      <LeftSection
        icon="fa-solid fa-wand-magic-sparkles"
        productName="Experimental AI summary"
        productDescription="Pick a symbol and generate a summary from its price history using Google Gemini. Output is uncited, may be wrong, and is not investment advice."
        tryDemo={DASHBOARD_URL}
        tryDemoLabel="Try it in the dashboard"
      />
      <RightSection
        icon="fa-solid fa-satellite-dish"
        productName="Simulated prices"
        productDescription="Quotes in this demo are generated and labelled as simulated. They are not market data and should not be used for financial decisions."
      />
      <TechStack />
      <OpenAccount />
    </>
  );
}

export default ProductPage;
