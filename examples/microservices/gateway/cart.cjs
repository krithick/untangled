// The gateway's cart (CommonJS).
class Cart {
  constructor() {
    this.items = [];
  }

  add(name, qty) {
    if (qty > 0) this.items.push([name, qty]);
    return this.items.length;
  }

  valid() {
    return this.items.length > 0;
  }
}

module.exports = { Cart };
