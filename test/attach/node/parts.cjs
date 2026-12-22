class Cart {
  #items = new Map();
  static made = 0;
  tag = ((x) => x + "!")("t");
  constructor(owner) {
    this.owner = owner;
    Cart.made++;
  }
  add(name, qty = 1) {
    this.#items.set(name, qty);
    return this;
  }
  get total() {
    let t = 0;
    this.#items.forEach((q) => { t += q; });
    return t;
  }
}
function counter(prefix) {
  let n = 0;
  return function next() {
    n++;
    return prefix + n;
  };
}
function walk(node) {
  let t = node.v;
  for (const k of node.kids) t += walk(k);
  return t;
}
module.exports = { Cart, counter, walk };
