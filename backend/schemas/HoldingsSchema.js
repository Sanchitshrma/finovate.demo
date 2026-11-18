const { Schema } = require("mongoose");

const HoldingsSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: "userdata", required: true },
  name: String,
  qty: Number,
  avg: Number,
  price: Number,
  net: String,
  day: String,
});

// One row per (user, symbol); also makes concurrent first-buys safe.
HoldingsSchema.index({ userId: 1, name: 1 }, { unique: true });

module.exports = { HoldingsSchema };
