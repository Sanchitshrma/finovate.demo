const { Schema } = require("mongoose");

const UserSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 254 },
    password: { type: String, required: true, select: false },
    // Virtual cash ledger. Legacy accounts get it lazily (see lib/funds.js).
    cash: { type: Number, default: 50000, min: 0 },
  },
  { timestamps: true }
);

module.exports = UserSchema;
