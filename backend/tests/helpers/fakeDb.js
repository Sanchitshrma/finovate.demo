/**
 * Tiny in-memory stand-in for the Mongoose models used by the app.
 * It models the one property the order logic relies on: a single
 * findOneAndUpdate/findOneAndDelete is ATOMIC (filter + change happen together).
 * Every operation first yields to the event loop so concurrent requests interleave.
 */
const tick = () => Promise.resolve();
const same = (a, b) => (a instanceof Date || b instanceof Date ? new Date(a).getTime() === new Date(b).getTime() : String(a) === String(b));
const num = (x) => (x instanceof Date ? x.getTime() : x);

function matches(doc, filter) {
  return Object.entries(filter).every(([key, cond]) => {
    const val = doc[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !(cond._bsontype)) {
      return Object.entries(cond).every(([op, arg]) => {
        if (op === "$gte") return val !== undefined && num(val) >= num(arg);
        if (op === "$gt") return val !== undefined && num(val) > num(arg);
        if (op === "$exists") return (val !== undefined) === arg;
        throw new Error("fakeDb: unsupported operator " + op);
      });
    }
    return val !== undefined && same(val, cond);
  });
}

function applyUpdate(doc, update) {
  for (const [op, fields] of Object.entries(update)) {
    for (const [k, val] of Object.entries(fields)) {
      if (op === "$inc") doc[k] = (doc[k] || 0) + val;
      else if (op === "$set") doc[k] = val;
      else throw new Error("fakeDb: unsupported update op " + op);
    }
  }
}

class FakeModel {
  constructor({ unique = [], defaults = {} } = {}) {
    this.docs = [];
    this.unique = unique;
    this.defaults = defaults;
    this.seq = 0;
  }
  _copy(d) { return d ? { ...d } : null; }

  async create(data) {
    await tick();
    const doc = { ...this.defaults, ...data, _id: String(++this.seq) };
    for (const fields of this.unique) {
      if (this.docs.some((d) => fields.every((f) => same(d[f], doc[f])))) {
        const err = new Error("E11000 duplicate key");
        err.code = 11000;
        throw err;
      }
    }
    this.docs.push(doc);
    return this._copy(doc);
  }
  async insertMany(list) { for (const d of list) await this.create(d); }
  findOne(filter) {
    const run = async () => { await tick(); return this._copy(this.docs.find((d) => matches(d, filter))); };
    const q = { select: () => q, then: (res, rej) => run().then(res, rej) };
    return q;
  }
  find(filter = {}) {
    const run = async () => { await tick(); return this.docs.filter((d) => matches(d, filter)).map((d) => this._copy(d)); };
    const q = { sort: () => q, then: (res, rej) => run().then(res, rej) };
    return q;
  }
  async findOneAndUpdate(filter, update) {
    await tick();
    const doc = this.docs.find((d) => matches(d, filter));
    if (!doc) return null;
    applyUpdate(doc, update); // returns the updated document (we always pass { new: true })
    return this._copy(doc);
  }
  async updateOne(filter, update) {
    await tick();
    const doc = this.docs.find((d) => matches(d, filter));
    if (doc) applyUpdate(doc, update);
  }
  async findOneAndDelete(filter) {
    await tick();
    const i = this.docs.findIndex((d) => matches(d, filter));
    return i === -1 ? null : this.docs.splice(i, 1)[0];
  }
  async countDocuments(filter = {}) { await tick(); return this.docs.filter((d) => matches(d, filter)).length; }
  async deleteOne(filter) { await this.findOneAndDelete(filter); }
  async deleteMany(filter) { await tick(); this.docs = this.docs.filter((d) => !matches(d, filter)); }
}

function createFakeModels() {
  return {
    Users: new FakeModel({ unique: [["email"]] }),
    Holdings: new FakeModel({ unique: [["userId", "name"]] }),
    Positions: new FakeModel(),
    Orders: new FakeModel(),
    Watchlist: new FakeModel({ unique: [["userId", "symbol"]] }),
    AuthHandoffs: new FakeModel({ unique: [["codeHash"]] }),
  };
}

module.exports = { createFakeModels };
