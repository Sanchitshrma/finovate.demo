// Wires the real Mongoose models in one place. Tests inject in-memory fakes instead.
module.exports = {
  Users: require("./UserModel"),
  Holdings: require("./HoldingsModel").HoldingsModel,
  Positions: require("./PositionsModel").PositionsModel,
  Orders: require("./OrdersModel").OrdersModel,
  Watchlist: require("./WatchlistModel").WatchlistModel,
  AuthHandoffs: require("./AuthHandoffModel").AuthHandoffModel,
};
