import React from "react";

const items = [
  { icon: "fa-brands fa-react", name: "React", desc: "Landing site and dashboard front-ends." },
  { icon: "fa-brands fa-node-js", name: "Node & Express", desc: "REST API with JWT-protected routes." },
  { icon: "fa-solid fa-database", name: "MongoDB", desc: "Users, orders, holdings and watchlists via Mongoose." },
  { icon: "fa-solid fa-wand-magic-sparkles", name: "Google Gemini", desc: "Experimental summaries, called through the backend." },
  { icon: "fa-solid fa-chart-area", name: "Chart.js", desc: "Price history charts." },
  { icon: "fa-solid fa-cloud-arrow-up", name: "Vercel & Render", desc: "Front-end and API hosting." },
];

function TechStack() {
  return (
    <div className="container py-5">
      <div className="row py-4 text-center g-4">
        <div className="col-12">
          <span className="section-tag">Under the hood</span>
          <h2 className="fw-bold mt-3 mb-2" style={{ fontSize: "2rem" }}>Tech stack</h2>
        </div>
        {items.map((it) => (
          <div className="col-6 col-lg-4" key={it.name}>
            <div className="feature-card h-100">
              <div className="icon-circle mx-auto mb-3"><i className={it.icon} aria-hidden="true"></i></div>
              <h6 className="fw-semibold mb-1">{it.name}</h6>
              <p className="text-muted mb-0" style={{ fontSize: "0.85rem" }}>{it.desc}</p>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export default TechStack;
