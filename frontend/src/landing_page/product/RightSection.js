import React from "react";

function RightSection({ icon, productName, productDescription, tryDemo, tryDemoLabel = "Try the demo" }) {
  return (
    <div className="container py-5">
      <div className="row align-items-center g-4">
        <div className="col-12 col-lg-6 p-3 p-md-4 order-2 order-lg-1">
          <h2 className="fw-bold">{productName}</h2>
          <p className="text-muted" style={{ lineHeight: 1.8 }}>{productDescription}</p>
          {tryDemo && (
            <a href={tryDemo} className="text-decoration-none">
              {tryDemoLabel} <i className="fa-solid fa-arrow-right" aria-hidden="true"></i>
            </a>
          )}
        </div>
        <div className="col-12 col-lg-6 order-1 order-lg-2 text-center">
          <div className="icon-circle mx-auto" style={{ width: 120, height: 120, fontSize: "2.75rem" }}>
            <i className={icon} aria-hidden="true"></i>
          </div>
        </div>
      </div>
    </div>
  );
}

export default RightSection;
